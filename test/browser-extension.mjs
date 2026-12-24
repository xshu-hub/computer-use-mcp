// Computer Use MCP end to end, headless. Edge (or Chrome for Testing) loads a temporary copy
// of extension/; the extension starts the prototype host through native
// messaging (a test-only host name, registered under HKCU and removed at the
// end); the host answers the lane's pipe challenge; the lane then drives the
// tab through chrome.debugger. Only a temporary profile is used.
// Set WCU_TEST_CHROME_FOR_TESTING to the path of Chrome for Testing's chrome.exe
// for Google Chrome native messaging coverage. Keep the regular profile untouched.
//
// Covered: connecting with no prompt, the approval for an existing tab, the
// outline of a cross-site (out-of-process) frame and a click in it, trusted
// clicks, typing, a dialog, a screenshot, refusing an unattended file upload, a new tab, letting go of
// the tab after the current turn, the state files the settings page reads, a server
// restart, a newer copy waiting for manual reload, and Stop
// in the popup stopping the current turn.
import assert from 'node:assert/strict';
import { browserFixture, enableTestExtensionDevelopment, launchTestChromium } from './browser-fixture.mjs';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserLane } from '../mcp/browser.mjs';
import { compileWithCsc, cscPath } from '../mcp/browser-extension-install.mjs';
import '../extension/debug-policy.js';
import { supportsExtensionPolicy } from '../mcp/browser-extension.mjs';

assert.equal(supportsExtensionPolicy({ version: '0.1.3', tabPolicy: 2 }), true);
assert.equal(supportsExtensionPolicy({ version: '0.1.4', tabPolicy: 2 }), true);
for (const hello of [null, {}, { tabPolicy: 2 }, { version: '0.1.1', tabPolicy: 1 }, { version: '0.1.2' },
  { version: '0.1.2', tabPolicy: 2 }, { version: '0.1.3', tabPolicy: 1 }, { version: '0.1.3', tabPolicy: '2' },
  { version: '0.1.3', tabPolicy: 3 }, { version: '0.1.3-beta', tabPolicy: 2 }, { version: '1.0' }]) {
  assert.equal(supportsExtensionPolicy(hello), false);
}

const policy = globalThis.wcuDebugPolicy;
for (const [method, params] of [
  ['Example.unavailable', {}], ['Runtime.evaluate', { expression: '1' }],
  ['WCU.readTable', { selector: 'table', expression: '1' }],
  ['WCU.readTable', { selector: 'table', contextId: 5 }],
  ...[{ kind: 'html' }, { kind: 'input', focused: 'form' }, { page: true }, { kind: 'scroll', deltaY: Infinity },
    { box: { x: 0, y: 0, width: -5, height: 42 } }, { box: { x: 0, y: 0, width: 42, height: 42, label: 'no' } }]
    .map(extra => ['WCU.indicator', { frameId: 'main', status: 'working', point: { x: 1, y: 2, ...extra } }]),
  ['Runtime.callFunctionOn', { functionDeclaration: 'function () { return 1; }' }],
  ['Page.addScriptToEvaluateOnNewDocument', { source: '1' }],
  ['Page.reload', { scriptToEvaluateOnLoad: '1' }], ['Page.navigate', { url: 'about:settings' }],
  ['WCU.expression', { operation: 'unlisted' }], ['WCU.elementFunction', { operation:'isConnected', objectId:'example', arguments:[{value:'extra'}] }]
]) {
  let sent = false;
  await assert.rejects(policy.command(method, params, async () => { sent=true; }), /unavailable/);
  assert.equal(sent, false);
}
assert.deepEqual(policy.event('Network.requestWillBeSent', {
  requestId:'example',type:'Document',request:{headers:{Authorization:'fixture',Cookie:'fixture'},postData:'fixture'}
}), {requestId:'example',type:'Document'});
assert.deepEqual(policy.event('Network.responseReceived', {
  requestId: 'example', type: 'Fetch', frameId: 'a', response: { status: 409, url: 'private', headers: { 'Set-Cookie': 'fixture' } }
}), { requestId: 'example', type: 'Fetch', frameId: 'a', response: { status: 409 } });
assert.equal(policy.event('Network.responseReceived', { type: 'Fetch', response: {status: 200} }), null);
assert.equal(policy.event('Network.responseReceived', { type: 'Image', response: {status: 404} }), null);
assert.equal(policy.event('Example.unlistedEvent',{value:'fixture'}), null);
assert.deepEqual(await policy.command('DOM.describeNode',{backendNodeId:1},async()=>({node:{
  nodeType:1,backendNodeId:1,attributes:['type','text','value','fixture','autocomplete','off']
}})),{node:{nodeType:1,backendNodeId:1,attributes:['type','text','autocomplete','off']}});
const protectedTree=await policy.command('Accessibility.getFullAXTree',{},async method=>{
  if(method==='DOM.describeNode') return {node:{attributes:['autocomplete','one-time-code']}};
  return {nodes:[{backendDOMNodeId:1,name:{type:'string',value:'fixture'},value:{type:'string',value:'fixture',sources:['fixture']}}]};
});
assert.ok(!JSON.stringify(protectedTree).includes('fixture'),'Sensitive input values and provenance are removed before native messaging');

const repo = fileURLToPath(new URL('..', import.meta.url));
const chromeForTesting = process.env.WCU_TEST_CHROME_FOR_TESTING;
if (chromeForTesting) assert.ok(existsSync(chromeForTesting), 'Chrome for Testing executable not found');
const app = chromeForTesting ? 'chrome' : 'edge';
// Chrome for Testing 159 identifies itself as Chromium via UA-CH, while
// it uses the Google Chrome native messaging registry on Windows.
const expectedExtension = chromeForTesting ? 'chromium' : app;
const vendor = chromeForTesting ? ['Google', 'Chrome'] : ['Microsoft', 'Edge'];
const executable = chromeForTesting || [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
  .map(dir => path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(file => existsSync(file));
if (!executable) {
  // The isolated runner recognizes an explicit SKIP line. A JSON payload with
  // exit code zero used to look like a passing live-browser test.
  console.log('SKIP Microsoft Edge is not installed');
  process.exit(0);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-extension-'));
const HOST = `com.wcu.computer_use.test${randomBytes(4).toString('hex')}`;
const REG = `HKCU\\Software\\${vendor.join('\\')}\\NativeMessagingHosts\\${HOST}`;
const extension = path.join(root, 'extension'), host = path.join(root, 'host'), profile = path.join(root, 'profile');
await mkdir(host, { recursive: true });
await cp(path.join(repo, 'extension'), extension, { recursive: true });
const sw = await readFile(path.join(extension, 'sw.js'), 'utf8');
assert.ok(sw.includes("const HOST = 'com.wcu.computer_use';"));
// The shipped acceptance path preserves the manifest and Stop cooldown.
// Only the native host name changes to isolate the temporary registration.
const shippedMode = process.argv.includes('--shipped');
assert.ok(sw.includes('const USER_STOP_MS = 10000;'));
const isolatedWorker = sw.replace("const HOST = 'com.wcu.computer_use';", `const HOST = '${HOST}';`);
await writeFile(path.join(extension, 'sw.js'), shippedMode ? isolatedWorker : isolatedWorker.replace('const USER_STOP_MS = 10000;', 'const USER_STOP_MS = 1500;'));
const manifestFile = path.join(extension, 'manifest.json');
const shippedManifest = await readFile(manifestFile, 'utf8');
const { key, version: shipped } = JSON.parse(shippedManifest);
// Use a known previous manifest to exercise the real popup's manual update path.
const running = shippedMode ? shipped : '0.1.5';
if (!shippedMode) {
  assert.notEqual(running, shipped);
  await writeFile(manifestFile, JSON.stringify({ ...JSON.parse(shippedManifest), version: running }));
}
const id = [...createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join('');

const pipe = `\\\\.\\pipe\\wcu-extension-test-${randomBytes(6).toString('hex')}`;
const secretFile = path.join(host, 'secret');
await writeFile(secretFile, randomBytes(32));
await cp(path.join(repo, 'extension-host', 'host.mjs'), path.join(host, 'host.mjs'));
await writeFile(path.join(host, 'host-config.json'), JSON.stringify({ pipe, secretFile }));
await writeFile(path.join(host, 'host.cmd'), `@"${process.execPath}" "%~dp0host.mjs" %*\r\n`);
// The host the plugin prefers: compiled from browser-host.cs with the Windows
// csc. Without csc the Node host stands in, as it does for the plugin.
const program = cscPath() ? 'browser-host.exe' : 'host.cmd';
if (program === 'browser-host.exe') await compileWithCsc(path.join(repo, 'extension-host', 'browser-host.cs'), path.join(host, program));
const manifest = path.join(host, `${HOST}.json`);
await writeFile(manifest, JSON.stringify({ name: HOST, description: 'Computer Use MCP extension test host', path: program, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] }));
const reg = (...args) => spawnSync('reg', args, { encoding: 'utf8' });
assert.equal(reg('add', REG, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f').status, 0);

// localhost is another site than 127.0.0.1, so its frame runs in a renderer of its own.
let otherSite = '';
const originalIcon = 'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E';
const route = (request, response) => {
  const pathname = new URL(request.url, 'http://fixture').pathname;
  if (pathname === '/delayed-image') {
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'no-store' });
      response.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64'));
    }, 3200);
    return;
  }
  const pages = {
    '/dynamic-form': '<!doctype html><meta charset="utf-8"><title>Dynamic form</title>' +
      '<label>Alias <input id="alias"></label>' +
      '<button onclick="document.querySelector(\'output\').textContent = document.getElementById(\'alias\').value + String(event.isTrusted)">' +
      '<svg aria-hidden="true" width="20" height="20"><circle cx="10" cy="10" r="8"/></svg></button>' +
      '<div tabindex="0"><svg aria-hidden="true" width="20" height="20"></svg></div><output></output>',
    '/page': '<!doctype html><meta charset="utf-8"><title>Extension fixture</title><h1 id="state">Waiting</h1>' +
      '<button onclick="document.getElementById(\'state\').textContent=\'Clicked \' + event.isTrusted">Press me</button>' +
      '<label>Name <input oninput="document.getElementById(\'echo\').textContent=\'Typed \' + this.value"></label><p id="echo"></p>' +
      '<button onclick="alert(\'Hello from the page\')">Raise alert</button>' +
      '<label>Attachment <input type="file" onchange="document.getElementById(\'file\').textContent=\'Chose \' + this.files[0].name"></label><p id="file"></p>' +
      `<iframe title="Other site" src="${otherSite}/frame" width="320" height="90"></iframe>` +
      '<table id="orders"><tr><th>Amount</th></tr><tr><td>42</td></tr><tr><td>17</td></tr></table>' +
      `<table hidden id="long"><tr><th>Notes</th></tr><tr><td>${'中'.repeat(76000)}</td></tr></table>`,
    '/frame': '<!doctype html><meta charset="utf-8"><title>Frame</title>' +
      '<style>button{position:relative}button::after{content:"";position:absolute;inset:0}</style>' +
      '<button onclick="this.textContent=\'Frame clicked \' + event.isTrusted">Inside frame</button>',
    '/second': `<!doctype html><title>Second page</title><link id="fixture-icon" rel="icon" href="${originalIcon}"><p>Second fixture</p>`,
    '/ready-before-load': `<!doctype html><title>Early input</title><link id="fixture-icon" rel="icon" href="${originalIcon}">` +
      '<button id="semantic" onclick="this.dataset.clicked=document.readyState + event.isTrusted">First action</button>' +
      '<button id="point" onclick="this.dataset.clicked=document.readyState + event.isTrusted">Second action</button>' +
      '<img src="/delayed-image" alt="Slow fixture image">',
  };
  const body = pages[pathname];
  response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  response.end(body ?? 'not found');
};
const site = http.createServer(route), other = http.createServer(route);
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => other.listen({ port: 0, host: '::', ipv6Only: false }, resolve));
otherSite = `http://localhost:${other.address().port}`;
const url = `http://127.0.0.1:${site.address().port}/page?token=secret`;
const upload = path.join(root, 'note.txt');
await writeFile(upload, 'extension upload');

const stateFile = path.join(root, 'control', 'browser-extension.json'), seenFile = path.join(host, 'seen.json');
// Connect browser is on as well, and "the user's browser" has remote debugging
// on (a DevToolsActivePort in a temporary LOCALAPPDATA): the extension's
// connection must be the only one offered.
const fakeLocal = path.join(root, 'local');
await mkdir(path.join(fakeLocal, ...vendor, 'User Data'), { recursive: true });
await writeFile(path.join(fakeLocal, ...vendor, 'User Data', 'DevToolsActivePort'), '9\n/devtools/browser/00000000-0000-0000-0000-000000000000\n');
const laneEnv = { ...process.env, WCU_BROWSER_APP: app, WCU_BROWSER_ATTACH_USER: '1', LOCALAPPDATA: fakeLocal, WCU_BROWSER_EXTENSION_PIPE: pipe, WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
  WCU_BROWSER_EXTENSION_STATE_FILE: stateFile, WCU_BROWSER_EXTENSION_SEEN_FILE: seenFile,
  WCU_USER_TABS_FILE: path.join(root, 'user-tabs.json'), WCU_ALLOWED_UPLOAD_ROOTS: root };
delete laneEnv.WCU_BROWSER_CDP_URL;
const stops = [];
const newLane = () => { const lane = new BrowserLane({ env: laneEnv }); lane.onUserStop = reason => stops.push(reason); return lane; };
let lane = newLane();
// The test's own DevTools port reaches the extension's service worker (for
// Stop in the popup); the lane never uses it.
const launchBrowser = () => launchTestChromium(executable, ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${extension}`, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-sync', chromeForTesting ? 'about:blank' : url]);
let browserProcess = launchBrowser();
const listed = async () => (await lane.annotateWindows({ windows: [] })).browserLane.browsers.find(item => item.source === 'extension');
const waitFor = async (check, ms = 20000) => {
  for (const until = Date.now() + ms; Date.now() < until; await new Promise(r => setTimeout(r, 200))) { const value = await check(); if (value) return value; }
  throw new Error('timed out waiting');
};
const pageText = result => result.text ?? result.page ?? JSON.stringify(result);
const idOf = (text, pattern) => {
  const found = /\[(t[0-9a-z]+:\d+)\]/.exec(text.split('\n').find(line => pattern.test(line)) ?? '')?.[1];
  assert.ok(found, `no line matches ${pattern} in\n${text}`);
  return found;
};
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The test copy refuses to attach for this long after a Stop (USER_STOP_MS above).
const USER_STOP_PAUSE_MS = shippedMode ? 10100 : 1600;

async function devtools() {
  const [port, target] = (await waitFor(async () => { try { return await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'); } catch { return null; } })).split('\n');
  const socket = new WebSocket(`ws://127.0.0.1:${port}${target.trim()}`);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let next = 0; const pending = new Map();
  socket.onmessage = event => { const message = JSON.parse(event.data); const waiter = pending.get(message.id); if (!waiter) return; pending.delete(message.id); message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result); };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const n = ++next; pending.set(n, { resolve, reject }); socket.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const worker = async expression => {
    const { targetInfos } = await send('Target.getTargets');
    const sw = targetInfos.find(info => info.type === 'service_worker' && info.url.startsWith(`chrome-extension://${id}/`));
    assert.ok(sw, 'the extension runs its service worker');
    const { sessionId } = await send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    try { return (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value; }
    finally { await send('Target.detachFromTarget', { sessionId }).catch(() => { }); }
  };
  return { send, worker, close: () => socket.close() };
}

// Some Chrome for Testing releases replace the command-line URL with a startup
// page. Create an ordinary user-side tab before exercising extension discovery.
async function prepareFixtureTab() {
  if (!chromeForTesting) return;
  const setup = await devtools();
  try {
    await setup.send('Target.createTarget', { url });
    await waitFor(async () => (await setup.send('Target.getTargets')).targetInfos.some(info => info.url === url));
  } finally { setup.close(); }
}

// Tests use the isolated browser's DevTools connection to see the same rendered
// page as the user. The plugin talks to the browser only through its native host.
async function fixturePage(tools, url) {
  const target = await waitFor(async () =>
    (await tools.send('Target.getTargets')).targetInfos.find(info => info.type === 'page' && info.url === url));
  const { sessionId } = await tools.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const send = (method, params = {}) => tools.send(method, params, sessionId);
  const evaluate = async expression => {
    const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!value.exceptionDetails, value.exceptionDetails?.exception?.description);
    return value.result.value;
  };
  async function cursor() {
    const { root } = await send('DOM.getDocument');
    const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-wcu-browser-status]' });
    if (!nodeId) return null;
    const { node } = await send('DOM.describeNode', { nodeId, depth: -1, pierce: true });
    const shadow = node.shadowRoots?.find(item => item.shadowRootType === 'closed');
    assert.ok(shadow, 'The visual cursor has its own closed shadow');
    const descendants = item => [item, ...(item.children ?? []).flatMap(descendants)];
    const children = descendants(shadow);
    assert.ok(!children.some(item => ['BUTTON', 'INPUT', 'A'].includes(item.nodeName)), 'The page indicator has no interactive controls');
    assert.ok(!children.some(item => item.nodeType === 3 && /正在使用|is using|^Stop$|^停止$/.test(item.nodeValue)), 'The indicator has no work or stop copy');
    const pointer = children.find(item => item.attributes?.some((key, index, attrs) =>
      key === 'class' && attrs[index + 1]?.split(' ').includes('pointer')));
    assert.ok(pointer, 'There is a visual cursor');
    return { on: pointer.attributes[pointer.attributes.indexOf('class') + 1].split(' ').includes('on') };
  }
  return { send, evaluate, cursor, close: () => tools.send('Target.detachFromTarget', { sessionId }) };
}

// Count changed pixels over a flat patch of a genuine fixture button. The
// human view includes the automation cursor there and the product screenshot excludes it.
async function verifyCursorIsolation(observer, browserLane, browserTab) {
  await observer.send('Page.bringToFront');
  const point = await observer.evaluate(`(() => {
    const control = document.createElement('button');
    control.id = 'cursor-fixture-control'; control.textContent = 'Fixture action';
    control.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);width:160px;height:52px;z-index:12345;border:0;background:rgb(210,38,109);color:transparent';
    control.addEventListener('click', event => { control.dataset.clicked = String(event.isTrusted); });
    document.body.append(control);
    const r=control.getBoundingClientRect();
    return {x:Math.round(r.left+r.width/2), y:Math.round(r.top+10), viewWidth:document.documentElement.clientWidth};
  })()`);
  const { x, y, viewWidth } = point;
  const countCursorPixels = base64 => observer.evaluate(`(async () => {
    const source=await createImageBitmap(await (await fetch('data:image/png;base64,' + ${JSON.stringify(base64)})).blob());
    const scale=source.width/${viewWidth}, canvas=new OffscreenCanvas(15,18), ctx=canvas.getContext('2d');
    ctx.drawImage(source,Math.round(${x}*scale),Math.round(${y}*scale),15*scale,18*scale,0,0,15,18);
    const data=ctx.getImageData(0,0,15,18).data; let count=0;
    for(let i=0;i<data.length;i+=4) if(Math.abs(data[i]-210)+Math.abs(data[i+1]-38)+Math.abs(data[i+2]-109)>45) count++;
    return count;
  })()`);
  const humanCount = async () => countCursorPixels((await observer.send('Page.captureScreenshot', { format: 'png', fromSurface: true })).data);
  try {
    await browserLane.run('move', { browserTab, x, y }, {});
    await waitFor(async () => (await observer.cursor())?.on);
    assert.equal(await observer.evaluate('document.querySelector("[data-wcu-work-banner]") === null'), true);
    const text = pageText(await browserLane.run('snapshot', { browserTab }, {}));
    assert.match(text, /Fixture action/);
    assert.doesNotMatch(text, /is using this browser|正在使用此浏览器|button "(?:Stop|停止)"/);
    const human = await waitFor(async () => { const n = await humanCount(); return n >= 8 && n; });
    const image = await browserLane.run('screenshot', { browserTab, maxWidth: viewWidth }, {});
    const model = await countCursorPixels(image.screenshot.base64);
    assert.equal(model, 0, 'Only the page surface appears in the model screenshot');
    const restored = await waitFor(async () => { const n = await humanCount(); return n >= 8 && n; });
    await browserLane.run('click', { browserTab, x, y }, {});
    assert.equal(await observer.evaluate('document.getElementById("cursor-fixture-control").dataset.clicked'), 'true');
    assert.match(pageText(await browserLane.run('snapshot', { browserTab }, {})), /Fixture action/);
    return { human, model, restored, unobstructedTrustedClick: true };
  } finally {
    await observer.evaluate('document.getElementById("cursor-fixture-control")?.remove()');
  }
}

async function clickToolbarControl(tools, id = 'stop', scope) {
  const popupContext = () => tools.worker(
    "chrome.runtime.getContexts({contextTypes:['POPUP']}).then(items=>items.find(item=>item.documentUrl===chrome.runtime.getURL('popup.html')))");
  assert.ok(await tools.worker('chrome.action.openPopup().then(() => true)'));
  const context = await waitFor(popupContext);
  assert.ok(context.documentId);
  const target = await waitFor(async () =>
    (await tools.send('Target.getTargets')).targetInfos.find(item => item.url === context.documentUrl));
  const { sessionId } = await tools.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  try {
    if (scope) {
      await waitFor(async () => (await tools.send('Runtime.evaluate', {
        expression: `(() => {
          const select = document.getElementById('scope');
          if (!select?.offsetWidth || select.disabled) return false;
          select.value = ${JSON.stringify(scope)};
          select.dispatchEvent(new Event('change'));
          return !document.getElementById('scope-actions').hidden;
        })()`, returnByValue: true,
      }, sessionId)).result.value);
    }
    const position = await waitFor(async () => (await tools.send('Runtime.evaluate', {
      expression: `(() => {
        const b=document.getElementById(${JSON.stringify(id)});
        if (!b || b.hidden || b.disabled) return null;
        const r=b.getBoundingClientRect();
        return r.width && {x:r.x+r.width/2,y:r.y+r.height/2,label:b.textContent,
          brand:document.getElementById('extension-name').textContent,
          allow:document.querySelector('label[for="allow"]').textContent,
          fits:document.body.scrollWidth <= document.body.clientWidth};
      })()`, returnByValue:true,
    }, sessionId)).result.value);
    assert.equal(position.brand, 'Computer Use MCP');
    assert.match(position.allow, /^(Allow AI to control this browser|允许 AI 操作此浏览器)$/);
    assert.equal(position.fits, true, 'Popup fits the toolbar width');
    if (id === 'stop') assert.match(position.label, /^(Stop|停止)$/);
    const point = { x:position.x, y:position.y, button:'left', clickCount:1 };
    await tools.send('Input.dispatchMouseEvent', { ...point, type:'mousePressed', buttons:1 }, sessionId);
    await tools.send('Input.dispatchMouseEvent', { ...point, type:'mouseReleased', buttons:0 }, sessionId);
    if (scope) await waitFor(async () => (await tools.send('Runtime.evaluate', {
      expression: `document.getElementById('scope-actions').hidden &&
        document.getElementById('scope').value === ${JSON.stringify(scope)}`, returnByValue: true,
    }, sessionId)).result.value);
    return { genuineToolbar:true,label:position.label };
  } finally {
    await tools.send('Target.closeTarget', { targetId:target.targetId }).catch(() => {});
    await waitFor(async () => !(await popupContext()));
  }
}

async function verifyEarlyInput(observer, lane, browserTab, baseUrl) {
  const address = new URL('/ready-before-load', baseUrl).href;
  await observer.send('Page.navigate', { url: address });
  await waitFor(() => observer.evaluate('location.pathname === "/ready-before-load" && document.readyState === "interactive"'));
  const snapshot = pageText(await lane.run('snapshot', { browserTab }, {}));
  await lane.run('click', { browserTab, elementId: idOf(snapshot, /button "First action"/) }, {});
  const point = await observer.evaluate('(()=>{const r=document.getElementById("point").getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
  await lane.run('click', { browserTab, ...point }, {});
  const phases = await observer.evaluate('["semantic","point"].map(id=>document.getElementById(id).dataset.clicked)');
  assert.deepEqual(phases, ['interactivetrue', 'interactivetrue'], 'Both trusted clicks occur before the image finishes loading');
  await waitFor(() => observer.evaluate('document.readyState === "complete"'));
  await lane.run('move', { browserTab, x: 160, y: 130 }, {});
  await waitFor(async () => (await observer.cursor())?.on);
  assert.equal(await observer.evaluate('document.querySelector("[data-wcu-work-banner]") === null'), true);
  return { beforeLoad: phases, cursorAfterLoad: true };
}

async function verifyLocalFeedback(observer, lane, browserTab) {
  await observer.evaluate(`document.body.insertAdjacentHTML('beforeend', '<input aria-label="Topic"><button>Show topic</button><p id="answer">Waiting</p>');
    window.edits = []; document.querySelector('input').oninput = e => edits.push(e.isTrusted);
    document.querySelector('button').onclick = e => { edits.push(e.isTrusted); document.getElementById('answer').textContent = document.querySelector('input').value; }; true`);
  const page = pageText(await lane.run('snapshot', { browserTab, includeScreenshot: false }, {}));
  const feedback = lane.localFeedback, observed = [];
  lane.localFeedback = function (tab, kind) {
    const probe = feedback.call(this, tab, kind);
    if (probe) observed.push(probe.then(value => [kind, value]));
    return probe;
  };
  try {
    await lane.run('set_value', { browserTab, elementId: idOf(page, /textbox "Topic"/), value: 'Coast' },
      { batchSuppressObservation: true, batchStep: { nextElement: true } });
    await lane.run('click', { browserTab, elementId: idOf(page, /button "Show topic"/), button: 'left' },
      { batchSuppressObservation: true, batchStep: { terminal: true } });
    assert.deepEqual(await observer.evaluate('[...edits, document.getElementById("answer").textContent]'), [true, true, 'Coast']);
    assert.deepEqual(await Promise.all(observed), [['inputFrame', true], ['clickFrame', true]]);
  } finally { lane.localFeedback = feedback; }
}

async function verifyPageScroll(observer, lane, browserTab) {
  await observer.evaluate(`document.body.style.minHeight='3000px'; window.offsets=[];
    addEventListener('scroll', () => offsets.push(scrollY)); true`);
  const motion = value => observer.send('Emulation.setEmulatedMedia', {
    features: value ? [{ name: 'prefers-reduced-motion', value }] : [],
  });
  try {
    await motion('no-preference');
    const down = await lane.run('scroll', { browserTab, deltaY: 480 }, {});
    assert.deepEqual(down.meta.pageScroll, { before: [0, 0], after: [0, 480] });
    assert.equal(await observer.evaluate('offsets.some(y => y > 0 && y < 480)'), true, 'A visible page scroll has intermediate frames');
    await motion('reduce');
    await observer.evaluate('offsets.length=0');
    const up = await lane.run('scroll', { browserTab, deltaY: -480 }, {});
    assert.deepEqual(up.meta.pageScroll, { before: [0, 480], after: [0, 0] });
    assert.equal(await observer.evaluate('offsets.some(y => y > 0 && y < 480)'), false, 'Reduced motion jumps directly to the destination');
  } finally { await motion(null); }
}

async function verifyIconRecovery(observer, endWork, maxMs) {
  const icon = () => observer.evaluate('document.getElementById("fixture-icon").getAttribute("href")');
  await waitFor(async () => (await observer.cursor())?.on);
  assert.equal(await icon(), originalIcon, 'The extension preserves the site icon during actions');
  const start = Date.now();
  await endWork();
  await waitFor(async () => (await icon()) === originalIcon && !(await observer.cursor())?.on, maxMs);
  return Date.now() - start;
}

const report = { executable, root };
let tools;
try {
  await prepareFixtureTab();
  let start = Date.now();
  const entry = await waitFor(async () => { const item = await listed(); return item?.tabs.some(tab => tab.title === 'Extension fixture') && item; }).catch(async error => {
    const probe = await devtools();
    try {
      const status = await probe.worker(`chrome.tabs.query({}).then(tabs => ({state, allowed, hostError, product:product(), brands:navigator.userAgentData?.brands,
        tabCount:tabs.length, fixture:tabs.some(t=>t.title==='Extension fixture'), local:tabs.some(t=>t.url?.startsWith('http://127.0.0.1:'))}))`);
      status.listedCount = (await listed())?.tabs?.length ?? null;
      throw new Error(`${app} extension did not list the fixture tab: ${JSON.stringify(status)}`, { cause: error });
    } finally { probe.close(); }
  });
  report.connectedMs = Date.now() - start;
  assert.equal(entry.status, 'connected');
  assert.equal(entry.connect, undefined, 'An extension browser needs no connect handle');
  const existing = entry.tabs.find(item => item.title === 'Extension fixture');
  assert.deepEqual(entry.library.sources, ['bookmarks','history','sessions','topSites','downloads']);
  const lookupId = entry.id + ':library-bookmarks', collectId = entry.id + ':library-result';
  const createSearch = () => lane.run('set_value', { elementId: lookupId, value: 'fixture lookup' }, {});
  const lookup = await createSearch();
  assert.equal(lookup.meta.status, 'pending');
  assert.match(lookup.meta.requestId, /^[a-f0-9-]{36}$/);
  const duplicate = await createSearch();
  assert.equal(duplicate.meta.status, 'busy');
  assert.equal(duplicate.meta.requestId, undefined);
  const pending = await lane.run('set_value', { elementId: collectId, value: lookup.meta.requestId }, {});
  assert.equal(pending.meta.status, 'pending');
  assert.equal(pending.text, undefined, 'Starting a search never shares a record');
  assert.ok(!existing.url.includes('token='), 'Addresses of the user\'s own tabs are listed without their query');
  assert.equal(readJson(laneEnv.WCU_USER_TABS_FILE).tabs[existing.id].requiresApproval, false, 'The desktop delegates this tab to the browser popup');
  await assert.rejects(lane.run('snapshot', { browserTab: existing.id }, {}), /TAB_APPROVAL_REQUIRED/, 'An existing tab asks in the extension before first access');
  await assert.rejects(lane.run('extract_table', { browserTab: existing.id }, {}), /TAB_APPROVAL_REQUIRED/);
  await assert.rejects(lane.run('snapshot', { browserTab: existing.id }, { policyApproved:true }), /TAB_APPROVAL_REQUIRED/, 'The local companion cannot approve a browser tab for the user');
  tools = await devtools();
  const untouchedPage = await fixturePage(tools, url);
  try { assert.equal(await untouchedPage.cursor(), null, 'Nothing is injected into an unapproved page'); }
  finally { await untouchedPage.close(); }
  await clickToolbarControl(tools, 'scope-apply', 'site');
  await clickToolbarControl(tools, 'allow-tab');
  const siblingUrl = new URL('/second', url).href;
  const siblingTarget = await tools.send('Target.createTarget', { url: siblingUrl });
  try {
    const sibling = await waitFor(async () => (await listed())?.tabs.find(tab => tab.title === 'Second page'));
    const snapshot = async tab => pageText(await lane.run('snapshot', { browserTab: tab.id }, {}));
    const [firstText, secondText] = await Promise.all([snapshot(existing), snapshot(sibling)]);
    assert.match(firstText, /Press me/);
    assert.match(secondText, /Second fixture/);
    const observer = await fixturePage(tools, siblingUrl);
    try {
      await observer.send('Page.navigate', { url: otherSite + '/frame' });
      await waitFor(async () => (await listed())?.tabs.find(tab => tab.id === sibling.id && tab.title === 'Frame'));
      await assert.rejects(snapshot(sibling), /TAB_APPROVAL_REQUIRED/);
      await clickToolbarControl(tools, 'scope-apply', 'session');
      assert.match(await snapshot(sibling), /Inside frame/);
      await observer.send('Page.navigate', { url: siblingUrl });
      await waitFor(async () => (await listed())?.tabs.find(tab => tab.id === sibling.id && tab.title === 'Second page'));
      assert.match(await snapshot(sibling), /Second fixture/);
    } finally { await observer.close(); }
  } finally { await tools.send('Target.closeTarget', siblingTarget); }
  await clickToolbarControl(tools, 'scope-apply', 'tab');
  await assert.rejects(lane.run('snapshot', { browserTab: existing.id }, {}), /TAB_APPROVAL_REQUIRED/);
  // A plain new-tab opens in the user's connected browser.
  const newPage = await lane.run('set_value', { elementId: 'new-tab', value:url }, {});
  const tab = newPage.meta.opened;
  assert.equal(tab.browser, entry.id, 'A plain new-tab uses the browser the extension connected');
  const lanes = (await lane.annotateWindows({ windows: [] })).browserLane;
  const candidates = lanes.browsers.filter(item => item.source === 'user');
  assert.match(lanes.attachUser.instruction, expectedExtension === app ? /Computer Use MCP extension|browser extension/i : /allow remote debugging/i);
  const candidate = await lane.userCandidate();
  assert.equal(candidate?.app, app);
  if (expectedExtension === app) {
    assert.deepEqual(candidates, [], 'The same browser is not offered again for remote debugging');
    await assert.rejects(lane.run('set_value', { elementId: `${candidate.key}:connect`, value: 'connect' }, {}), /already connected through the Computer Use MCP extension/, 'No Allow prompt for a browser the extension serves');
  } else {
    assert.deepEqual(candidates.map(item => item.id), [candidate.key], 'A separate regular Chrome profile stays available alongside Chromium');
    assert.notEqual(candidate.key, entry.id);
  }

  // The settings page's files: connected now, and seen.
  assert.deepEqual(readJson(stateFile)?.browsers.map(item => item.app), [expectedExtension]);
  assert.equal(readJson(seenFile)?.[expectedExtension]?.extensionVersion, running);

  let page = await waitFor(async () => {
    const current = pageText(await lane.run('snapshot', { browserTab: tab.id }, {}));
    return current.includes('Inside frame') && current;
  }, 10000);
  assert.match(page, /Press me/);
  assert.match(page, /Inside frame/, 'A cross-site frame is read through its own session');
  const table = await lane.run('extract_table', { browserTab: tab.id, selector: '#orders', offset: 1, limit: 1 }, {});
  assert.deepEqual(table.meta.extraction.rows, [{ Amount: '17' }]);
  const large = await lane.run('extract_table', { browserTab: tab.id, selector: '#long', exportRows: true }, {});
  assert.equal(large.meta.extraction.dataset_complete, true);
  assert.equal(large.meta.extraction.rows[0].Notes, '中'.repeat(76000));
  await lane.run('click', { browserTab: tab.id, elementId: idOf(page, /button "Press me"/) }, {});
  await lane.releaseExtensionTab(lane.tabs.get(tab.id));
  await lane.run('click', { browserTab: tab.id, elementId: idOf(page, /button "Inside frame"/) }, {});
  page = pageText(await lane.run('snapshot', { browserTab: tab.id }, {}));
  assert.match(page, /Clicked true/, 'The click reaches the page as a trusted event');
  assert.match(page, /Frame clicked true/, 'A click on the button’s ::after inside the cross-site frame lands');

  const field = idOf(page, /textbox "Name"/);
  let result = await lane.run('set_value', { browserTab: tab.id, elementId: field, value: 'Li Lei' }, {});
  assert.equal(result.meta.verifyValue, 'Li Lei');
  await lane.run('click', { browserTab: tab.id, elementId: field }, {});
  await lane.run('keypress', { browserTab: tab.id, keys: ['ctrl', 'a'] }, {});
  result = await lane.run('type_text', { browserTab: tab.id, text: '韩梅梅' }, {});
  assert.equal(result.meta.verifyValue, '韩梅梅', 'Typed text lands in the focused field');

  result = await lane.run('click', { browserTab: tab.id, elementId: idOf(page, /button "Raise alert"/) }, {});
  assert.deepEqual(result.meta.dialog, { type: 'alert', message: 'Hello from the page' });
  result = await lane.run('keypress', { browserTab: tab.id, keys: ['Enter'] }, {});
  assert.equal(result.meta.handledDialog, 'accepted');

  result = await lane.run('screenshot', { browserTab: tab.id, maxWidth: 800 }, {});
  const png = Buffer.from(result.screenshot.base64, 'base64');
  assert.equal(png.toString('ascii', 1, 4), 'PNG');
  assert.ok(result.screenshot.width > 100 && result.screenshot.height > 100, 'The screenshot shows the page');

  const fileInput = idOf(page, /Attachment/);
  await assert.rejects(lane.run('set_value', { browserTab: tab.id, elementId: fileInput, value: upload }, {}), /file picker|choose the file/i);
  assert.doesNotMatch(pageText(await lane.run('snapshot', { browserTab: tab.id }, {})), /Chose note\.txt/, 'A path in a native message cannot select a local file');

  // A short reasoning gap should not cause the browser to recreate its
  // debugger bar. A long idle gap should still release the session.
  const laneTab = lane.tabs.get(tab.id);
  assert.equal(laneTab.browser.visualFeedback, true);
  assert.equal(laneTab.browser.quietLocal, true);
  assert.equal(laneTab.browser.localFeedback, true);
  const priorSession = laneTab.sessionId;
  await sleep(3200);
  assert.equal(laneTab.indicator, 'settling');
  assert.equal(laneTab.sessionId, priorSession);
  await waitFor(() => tools.worker('settling()'));
  await lane.run('snapshot', { browserTab: tab.id }, {});
  assert.equal(laneTab.sessionId, priorSession);
  assert.equal(await tools.worker('settling()'), false);
  start = Date.now();
  await waitFor(() => laneTab.sessionId === null, 16000);
  report.releasedMs = Date.now() - start;
  assert.ok(report.releasedMs >= 11500);
  const runHere = (action, args) => lane.run(action, {browserTab: tab.id, ...args}, {});
  assert.equal((await runHere('set_value', {elementId: field, value: 'After idle'})).meta.verifyValue, 'After idle');
  await lane.releaseExtensionTab(laneTab);
  const chooser = await runHere('click', {elementId: fileInput});
  assert.equal(chooser.meta.fileChooser?.input, fileInput, 'A real file input still reports its chooser after reattachment');
  assert.match(chooser.meta.verificationNote, /No file was selected/);
  const {viewportBox: box} = (await runHere('element_info', {elementId: field})).meta;
  const point = {x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2)};
  await runHere('click', {elementId: idOf(page, /button "Press me"/)});
  await runHere('screenshot', {});
  await lane.releaseExtensionTab(laneTab);
  await runHere('click', point);
  await lane.releaseExtensionTab(laneTab);
  await runHere('keypress', {keys: ['ctrl','a']});
  await lane.releaseExtensionTab(laneTab);
  assert.equal((await runHere('type_text', {text: 'Reconnected'})).meta.verifyValue, 'Reconnected');

  // A genuine partial failure must undo interception on the other renderer
  // and must not let a subsequent click skip the guard.
  const raw = lane.frames.raw;
  let armed = 0, disarmed = 0, mouseEvents = 0;
  lane.frames.raw = function (target, session, method, params, ...rest) {
    if (target === laneTab && method === 'Page.setInterceptFileChooserDialog') {
      if (!params.enabled) disarmed++;
      else if (++armed === 2) return Promise.reject(new Error('fixture renderer unavailable'));
    }
    return raw.call(this, target, session, method, params, ...rest);
  };
  const mouse = lane.mouse;
  lane.mouse = function (...args) { mouseEvents++; return mouse.apply(this, args); };
  try {
    await assert.rejects(runHere('click', point), /BROWSER_FILE_CHOOSER_GUARD/);
    assert.equal(mouseEvents, 0);
    assert.equal(laneTab.acting, 0);
    assert.equal(laneTab.intercepting, false);
    assert.equal(disarmed, 2);
    await runHere('click', point);
    assert.equal(armed, 4);
    assert.equal(mouseEvents, 1);
  } finally { lane.frames.raw = raw; lane.mouse = mouse; }
  await lane.releaseExtensionTab(laneTab);
  assert.match(pageText(await lane.run('snapshot', { browserTab: tab.id }, {})), /Clicked true/, 'A released tab attaches again on the next call');
  // A call that starts while the tab is being let go attaches anew rather
  // than using the session on its way out.
  const [, raced] = await Promise.all([lane.releaseExtensionTab(laneTab), lane.run('snapshot', { browserTab: tab.id }, {})]);
  assert.match(pageText(raced), /Clicked true/, 'A call during the release still reads the page');
  const refreshedInput = idOf(pageText(raced), /Attachment/);
  assert.equal(refreshedInput, fileInput, 'Reattaching the same document preserves backend node identity');
  assert.equal((await lane.run('element_info', { elementId: refreshedInput }, {})).meta.ok, true);

  const foreground = () => tools.worker('chrome.tabs.query({active:true}).then(list=>list.map(t=>t.id).sort())');
  const beforeOpen = await foreground();
  const opened = await lane.run('set_value', { elementId: `${entry.id}:new-tab`, value: `http://127.0.0.1:${site.address().port}/second` }, {});
  assert.deepEqual(await foreground(), beforeOpen, 'Opening and grouping a task tab preserves the active tab');
  assert.match(pageText(opened), /Second fixture/);
  const openedId = opened.meta.opened.id;
  const secondUrl = new URL('/second', url).href;
  const positionFor = async address => {
    const id = await tools.worker(`chrome.tabs.query({}).then(list => list.find(t => t.url === ${JSON.stringify(address)}).id)`);
    assert.ok(Number.isInteger(id));
    return () => tools.worker(`chrome.tabs.get(${id}).then(({windowId, index, groupId}) => ({windowId, index, groupId}))`);
  };
  const tabPosition = await positionFor(secondUrl);
  const initialPosition = await tabPosition();
  assert.ok(initialPosition.groupId >= 0, 'The extension groups its newly created tab');
  const observedPage = await fixturePage(tools, secondUrl);
  try {
    lane.seriesActive = () => true;
    await lane.run('snapshot', { browserTab: openedId }, {});
    assert.deepEqual(await foreground(), beforeOpen);
    await observedPage.evaluate(`window.iconChanges = 0; new MutationObserver(list => window.iconChanges += list.length)
      .observe(document.getElementById('fixture-icon'), {attributes:true,attributeFilter:['href']}); true`);
    await verifyCursorIsolation(observedPage, lane, openedId);
    await verifyPageScroll(observedPage, lane, openedId);
    await verifyLocalFeedback(observedPage, lane, openedId);
    report.localFeedback = true;
    assert.equal(await observedPage.evaluate('window.iconChanges'), 0, 'Actions and screenshots never swap the website favicon');
    await verifyEarlyInput(observedPage, lane, openedId, url);
    lane.seriesActive = () => false;
    await waitFor(() => lane.tabs.get(openedId).sessionId === null);
    assert.equal((await observedPage.cursor())?.on ?? false, false, 'The cursor disappears when work ends');
    assert.deepEqual(await tabPosition(), initialPosition, 'An idle debugger release keeps the group and tab position');
    await lane.run('snapshot', { browserTab: openedId }, {});
    assert.ok(lane.tabs.get(openedId).sessionId);
    assert.deepEqual(await tabPosition(), initialPosition, 'Reattaching leaves the tab strip unchanged');
    await lane.releaseExtensionTab(lane.tabs.get(openedId));
    assert.deepEqual(await tabPosition(), initialPosition, 'Repeated releases keep the original group');
  } finally { lane.seriesActive = () => false; await observedPage.close(); }

  const pauseUrl = new URL('/second?toolbar-pause', url).href;
  const pauseTab = (await lane.run('set_value', { elementId: entry.id + ':new-tab', value: pauseUrl }, {})).meta.opened;
  const pausePosition = await positionFor(pauseUrl);
  assert.equal((await pausePosition()).groupId, initialPosition.groupId, 'A second task tab joins the idle tab in its original group');
  const pausePage = await fixturePage(tools, pauseUrl);
  try {
    lane.seriesActive = () => true;
    await pausePage.send('Page.bringToFront');
    await lane.run('move', { browserTab: pauseTab.id, x: 110, y: 100 }, {});
    await verifyIconRecovery(pausePage, () => clickToolbarControl(tools, 'allow'), 3000);
    await waitFor(() => tools.worker("chrome.storage.local.get('allowed').then(s => s.allowed === false)"));
    await waitFor(async () => (await tabPosition()).groupId === -1, 3000);
    await clickToolbarControl(tools, 'allow');
    await waitFor(async () => (await listed())?.status === 'connected');
  } finally { lane.seriesActive = () => false; await pausePage.close(); }

  // If the debugger is already gone, the page lease must remove the cursor
  // without a final native cleanup message. Perform this only on our own tab.
  const leaseUrl = new URL('/second?lease-expiry', url).href;
  const leaseTab = (await lane.run('set_value', { elementId: entry.id + ':new-tab', value: leaseUrl }, {})).meta.opened;
  const leasePage = await fixturePage(tools, leaseUrl);
  try {
    lane.seriesActive = () => true;
    await leasePage.send('Page.bringToFront');
    await lane.run('move', { browserTab: leaseTab.id, x: 110, y: 100 }, {});
    await verifyIconRecovery(leasePage, () => tools.worker(
      'chrome.tabs.query({}).then(tabs => chrome.debugger.detach({tabId:tabs.find(t=>t.url===' + JSON.stringify(leaseUrl) + ').id})).then(()=>true)'
    ), 9000);
  } finally { lane.seriesActive = () => false; await leasePage.close(); }

  // The server restarts (a settings change, an update): the host reconnects by itself.
  await clickToolbarControl(tools, 'scope-apply', 'session');
  lane.close();
  lane = newLane();
  start = Date.now();
  const again = await waitFor(async () => { const item = await listed(); return item?.tabs.some(item2 => item2.title === 'Extension fixture') && item; });
  report.reconnectMs = Date.now() - start;
  assert.equal(again.id, entry.id, 'The same browser keeps its id across a server restart');
  const after = (await listed()).tabs.find(item => item.title === 'Extension fixture');
  await assert.rejects(lane.run('snapshot', { browserTab: after.id }, { policyApproved: true }), /TAB_APPROVAL_REQUIRED/);

  // A server reconnect alone cannot detect a browser disabling an unpacked
  // extension at the next browser startup. Reopen the very same profile.
  await clickToolbarControl(tools, 'scope-apply', 'always');
  if (app === 'edge') await enableTestExtensionDevelopment(tools.send);
  const exited = once(browserProcess, 'exit', { signal: AbortSignal.timeout(15000) });
  await tools.send('Browser.close');
  assert.equal((await exited)[0], 0);
  tools.close();
  await waitFor(async () => !(await listed()));
  if (chromeForTesting) await rm(path.join(profile, 'DevToolsActivePort'), { force: true });
  browserProcess = launchBrowser();
  await prepareFixtureTab();
  const reopened = await waitFor(async () => {
    const item = await listed();
    return item?.tabs.some(tab => tab.title === 'Extension fixture') && item;
  });
  assert.equal(reopened.id, entry.id, 'The extension reconnects with the same profile after browser restart');
  tools = await devtools();
  const reopenedTab = reopened.tabs.find(item => item.title === 'Extension fixture');
  assert.match(pageText(await lane.run('snapshot', { browserTab: reopenedTab.id }, {})), /Press me/);
  await clickToolbarControl(tools, 'scope-apply', 'tab');
  await assert.rejects(lane.run('snapshot', { browserTab: reopenedTab.id }, {}), /TAB_APPROVAL_REQUIRED/);

  // Replacing files must not reload a live worker behind the user's back.
  assert.equal(await tools.worker('chrome.runtime.getManifest().version'), running);
  if (!shippedMode) await writeFile(manifestFile, shippedManifest);
  lane.close();
  lane = newLane();
  const updated = await waitFor(async () => { const item = await listed(); return item?.tabs.some(t => t.title === 'Extension fixture') && item; });
  assert.equal(updated.id, entry.id);
  // An idle worker and a new connection must not apply a staged update.
  if (!shippedMode) await clickToolbarControl(tools, 'defer-extension-update');
  assert.equal(await tools.worker('chrome.runtime.getManifest().version'), running);
  assert.equal(readJson(stateFile).browsers[0].extensionVersion, running);

  // Stop in the popup: the plugin stops the turn, and a call right after is refused.
  const workingUrl = new URL('/second?toolbar-stop', url).href;
  const working = (await lane.run('set_value', { elementId: `${updated.id}:new-tab`, value: workingUrl }, {})).meta.opened;
  assert.ok(lane.tabs.get(working.id).sessionId, 'The tab is attached during automation');
  const stoppingPage = await fixturePage(tools, workingUrl);
  try {
    lane.seriesActive = () => true;
    await stoppingPage.send('Page.bringToFront');
    await lane.run('move', { browserTab: working.id, x: 100, y: 90 }, {});
    await verifyIconRecovery(stoppingPage, () => clickToolbarControl(tools), 3000);
  } finally { lane.seriesActive = () => false; await stoppingPage.close(); }
  await waitFor(() => stops.includes('popup'), 5000);
  assert.deepEqual(stops, ['popup'], 'Stop in the popup reaches the plugin once');
  await waitFor(() => lane.tabs.get(working.id)?.sessionId === null, 5000);
  await assert.rejects(lane.run('snapshot', { browserTab: working.id }, {}), /USER_STOPPED/, 'A call right after Stop is refused');

  // The toolbar's Stop button interrupts the running MCP tool and the rest of the turn.
  lane.close(); lane = null;
  const { McpTestClient } = await import('./mcp-test-client.mjs');
  const serverFixture = await browserFixture(process.env.WCU_TEST_DIRECT_ADAPTER === '0' ? 'auto' : 'off', {
    LOCALAPPDATA: fakeLocal, WCU_BROWSER_APP: app,
    WCU_SETTINGS_JSON: JSON.stringify({ browserExtension: true }), WCU_BROWSER_EXTENSION_SETUP: '0',
    WCU_BROWSER_EXTENSION_PIPE: pipe, WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
    WCU_BROWSER_EXTENSION_STATE_FILE: stateFile, WCU_BROWSER_EXTENSION_SEEN_FILE: seenFile,
    WCU_ALLOWED_UPLOAD_ROOTS: root,
  });
  const serverEnv = serverFixture.env;
  serverEnv.WCU_BROWSER_ATTACH_USER = '1';
  const toolText = result => result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
  const server = new McpTestClient(process.execPath, [path.join(repo, 'mcp', 'server.mjs')], { env: serverEnv });
  try {
    await server.init();
    const browser = await waitFor(async () => {
      const list = await server.call('list_windows', {});
      assert.ok(!list.isError, toolText(list) + '\n' + server.stderr.slice(-1000));
      return JSON.parse(toolText(list).split('\n')[0]).browserLane?.browsers?.find(item => item.source === 'extension');
    });
    await sleep(USER_STOP_PAUSE_MS);
    const address = new URL('/dynamic-form?toolbar-stop', url).href;
    const opened = await server.call('set_value', { elementId: browser.id + ':new-tab', value: address });
    assert.ok(!opened.isError, toolText(opened));
    const browserTab = JSON.parse(toolText(opened).split('\n')[0]).opened.id;
    const formPosition = await positionFor(address);
    const originalPosition = await formPosition();
    assert.ok(originalPosition.groupId >= 0);
    const form = await fixturePage(tools, address);
    try {
      const readForm = async () => {
        const result = await server.call('snapshot', {browserTab});
        assert.ok(!result.isError, toolText(result));
        return toolText(result);
      };
      const detachForm = async () => {
        // Use the worker's idle path so the native host also receives detach.
        assert.ok(await tools.worker(`chrome.tabs.query({}).then(async list => {
          const tabId = list.find(tab=>tab.url===${JSON.stringify(address)}).id;
          const active = tabs.get(tabId);
          if (active) await detach(active.session, 'idle');
          return !tabs.has(tabId);
        })`));
        assert.deepEqual(await formPosition(), originalPosition, 'Worker idle detach keeps the MCP task group');
      };
      const before = await readForm();
      const alias = idOf(before, /textbox "Alias"/);
      const icon = idOf(before, /button \(unnamed\) center=\(\d+,\d+\)/);
      assert.match(before, /generic \(focusable\) center=/);
      await detachForm();
      const edit = await server.call('set_value', {browserTab, elementId: alias, value: 'Fixture'});
      assert.ok(!edit.isError, toolText(edit));
      await detachForm();
      const click = await server.call('click', {browserTab, elementId: icon});
      assert.ok(!click.isError, toolText(click));
      assert.equal(await form.evaluate('document.querySelector("output").textContent'), 'Fixturetrue');
      await detachForm();
      await form.evaluate('document.querySelector("input").replaceWith(document.querySelector("input").cloneNode())');
      const removed = await server.call('set_value', {browserTab, elementId: alias, value: 'Wrong'});
      assert.ok(removed.isError && /BROWSER_ELEMENT_STALE/.test(toolText(removed)), toolText(removed));
      assert.equal(await form.evaluate('document.querySelector("input").value'), 'Fixture');
      const current = idOf(await readForm(), /textbox "Alias"/);
      assert.notEqual(current, alias);
      await detachForm();
      await form.send('Page.reload');
      await waitFor(() => form.evaluate('document.querySelector("input")?.value === ""').catch(() => false));
      const navigated = await server.call('set_value', {browserTab, elementId: current, value: 'Wrong'});
      // The physical target check may detect the navigation before the DOM lookup.
      assert.ok(navigated.isError && /BROWSER_ELEMENT_STALE|WORKFLOW_DOCUMENT_CHANGED/.test(toolText(navigated)), toolText(navigated));
      assert.equal(await form.evaluate('document.querySelector("input").value'), '');
      const refreshed = idOf(await readForm(), /textbox "Alias"/);
      const retry = await server.call('set_value', {browserTab, elementId: refreshed, value: 'New page'});
      assert.ok(!retry.isError, toolText(retry));
      assert.equal(await form.evaluate('document.querySelector("input").value'), 'New page');
    } finally { await form.close(); }
    let finished = false;
    const waiting = server.call('wait_for', {
      browserTab, condition: 'text', query: 'A marker absent from this fixture', timeoutMs: 30000, intervalMs: 100,
    }).then(result => { finished = true; return result; });
    await sleep(800);
    assert.equal(finished, false, 'The real wait is pending before Stop');
    assert.deepEqual(await formPosition(), originalPosition, 'Typing, clicks, reload and wait keep the original tab position');
    await clickToolbarControl(tools);
    const stopped = await waiting;
    await waitFor(async () => (await formPosition()).groupId === -1, 3000);
    assert.equal(stopped.isError, true);
    assert.match(toolText(stopped), /COMPUTER_USE_STOPPED_BY_USER/, 'Stop interrupts the running wait');
    const refused = await server.call('snapshot', { browserTab });
    assert.equal(refused.isError, true);
    assert.match(toolText(refused), /COMPUTER_USE_STOPPED_BY_USER/, 'Stop applies to the rest of the turn');
  } finally {
    try { await server.closeAsync(5000); }
    finally { await serverFixture.close(); }
  }
  report.serverStop = true;
  report.passed = true;
  console.log(JSON.stringify({ passed: true, app: expectedExtension, host: program, listedWithoutPrompt: true, approvalStillAsked: true, crossSiteFrame: true, trustedClick: true, typing: true, dialog: true,
    screenshot: true, unattendedUploadRefused: true, releasedAfterTurn: true, newTab: true, reconnectAfterServerRestart: true, noAutomaticReload: true, cursorOnly: true, toolbarStoppedPendingWait: true, userStop: true, serverStop: report.serverStop,
    siteScope: true, parallelExistingTabs: true, crossOriginScope: true, sessionScope: true, persistedScope: true, scopeRevoked: true,
    reconnectAfterBrowserRestart: true, connectedMs: report.connectedMs, releasedMs: report.releasedMs, reconnectMs: report.reconnectMs,
    stableTaskGroup: true, preservedActiveTab: true, faviconChanges: 0, sameSessionAfter3200ms: true, scrollMotion: true, reducedMotion: true, localFeedback: report.localFeedback,
    tableRead: true, reattachedInput: true, chooserRollback: true, unnamedIcon: true, replacedNodeRejected: true, detachedReloadRejected: true,
    manifestVersion: running, stopCooldownMs: USER_STOP_PAUSE_MS - 100, manualReloadPending: !shippedMode }));
} finally {
  tools?.close();
  lane?.close();
  if (browserProcess.exitCode === null && browserProcess.signalCode === null) browserProcess.kill();
  reg('delete', REG, '/f');
  assert.notEqual(reg('query', REG).status, 0, 'The test host registration is removed');
  site.close(); other.close();
}
