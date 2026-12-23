// Browser lane end to end through the real MCP server: a headless agent
// browser on a throwaway profile and a local fixture site. No desktop input.
import assert from 'node:assert/strict';
import {TOOL_NAMES} from '../mcp/settings.mjs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { browserFixture, launchTestChromium } from './browser-fixture.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const pages = {
  '/receipts': `<!doctype html><title>Receipts</title><button onclick="submitOnce('remove')">Remove</button>
    <button onclick="submitOnce('reject')">Reject</button><p id="cart">Blue Top</p><p>Existing receipt</p>
    <script>async function submitOnce(key) {
      const response = await fetch('/receipt/' + key, {method:'POST'});
      if (response.ok) setTimeout(() => document.querySelector('#cart').textContent='Cart is empty!', 450);
    }</script>`,
  '/debounced': `<!doctype html><meta charset="utf-8"><title>Debounced form</title>
    <h2>Order R-42</h2><label>Product<input id="product"></label><div id="feedback">Waiting</div>
    <script>
      const refresh = () => setTimeout(async () => {
        const value = await (await fetch('/validation')).text();
        document.querySelector('#feedback').textContent = value + ' ' + document.querySelector('#product').value;
      }, 65);
      document.querySelector('#product').oninput = refresh;
      document.querySelector('#product').onkeydown = event => {
        if (event.key === 'Enter') {
          const feedback = document.querySelector('#feedback');
          feedback.replaceWith(feedback.cloneNode(true));
        }
      };
    </script>`,
  '/': `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>Lane Fixture</title></head><body>
<nav><a href="/page2">下一页</a></nav>
<main><h1>浏览器通道测试页</h1>
<form action="/search" method="get"><label>关键词 <input name="q" placeholder="搜索"></label> <button type="submit">搜索</button></form>
<button onclick="const p=document.createElement('p');p.textContent='你输入了：'+document.querySelector('input[name=q]').value;document.querySelector('main').append(p)">显示输入</button>
<label><input type="checkbox"> 记住我</label>
<select><option value="bj">北京</option><option value="sh">上海</option></select>
<div id="cover" style="position:fixed;left:0;top:0;width:100%;height:40px;background:#fff;display:none;z-index:10">遮挡层</div>
<button style="position:fixed;left:5px;top:5px">被遮挡的按钮</button>
<button onclick="document.getElementById('cover').style.display='block'">打开遮挡</button>
<button onclick="setTimeout(()=>{const p=document.createElement('p');p.textContent='延迟出现';document.body.append(p)},600)">延迟</button>
<button onclick="alert('你好')">弹窗</button>
</main></body></html>`,
  '/page2': '<!doctype html><meta charset="utf-8"><title>第二页</title><h1>第二页内容</h1><a href="/">返回首页</a>',
  // Over 4 MiB of accessibility tree in one DevTools message.
  '/long': '<!doctype html><meta charset="utf-8"><title>长页</title><ul>' + Array.from({ length: 3000 }, (_, i) => `<li>项目 ${i} 的说明文字</li>`).join('') + '</ul>',
  '/onload-alert': '<!doctype html><meta charset="utf-8"><title>加载弹窗</title><script>alert("加载即弹窗")</script><h1>弹窗之后</h1>',
  '/leave': `<!doctype html><meta charset="utf-8"><title>离开确认</title><script>addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = ''; })</script><button>改草稿</button>`,
  '/more': `<!doctype html><meta charset="utf-8"><title>更多</title>
<button onclick="document.getElementById('a').textContent='回答：'+prompt('你的名字？','默认名')">提问</button><p id="a">回答：</p>
<p ondblclick="this.textContent='双击到了'">双击这行</p><a href="/page2" target="_blank">新窗口</a>
<label>附件 <input type="file" onchange="document.getElementById('n').textContent='选了：'+this.files[0].name"></label><p id="n"></p>
<div role="region" aria-label="滚动区" style="height:120px;overflow:auto">${Array.from({ length: 60 }, (_, i) => `<p>行 ${i}</p>`).join('')}</div>`,
  '/other-site': '<!doctype html><meta charset="utf-8"><title>另一站</title>' + Array.from({ length: 200 }, (_, i) => `<button onclick="document.title='另一站第${i}个被点'">另一站按钮${i}</button>`).join(''),
  '/controls': `<!doctype html><meta charset="utf-8"><title>控件</title>
<label>只读日期 <input type="date" readonly value="2026-01-01"></label>
<label>禁用下拉 <select disabled><option>甲</option><option>乙</option></select></label>
<label>城市 <select onchange="alert('选了' + this.value)"><option value="bj">北京</option><option value="sh" disabled>上海</option></select></label>
<label>数量 <input type="number" value="12"></label>
<label>同意 <input type="checkbox" checked></label>
<label>红色 <input type="radio" name="c" checked></label>
<label>第一 <input></label> <label>第二 <input></label>
<button onkeydown="this.textContent = event.key + ':' + event.code">按键</button>
<button onclick="fetch('/slow').then(() => document.title = '慢请求完成')">慢请求</button>
<div id="host"></div><script>host.attachShadow({ mode: 'open' }).innerHTML = '<label>影子输入 <input></label>'</script>`
};
const receiptPosts = [];
const route = (request, response) => {
  const url = new URL(request.url, 'http://fixture');
  if (request.method === 'POST' && url.pathname.startsWith('/receipt/')) {
    receiptPosts.push(url.pathname);
    response.writeHead(url.pathname.endsWith('/reject') ? 409 : 200);
    return response.end();
  }
  if (url.pathname === '/validation') return setTimeout(() => response.end('Saved'), 180);
  if (url.pathname === '/slow') return setTimeout(() => response.end('ok'), 1500);
  const q = url.searchParams.get('q') ?? '';
  const body = url.pathname === '/search' ? `<!doctype html><meta charset="utf-8"><title>结果 - ${q}</title><h1>搜索结果</h1><ul><li><a href="/page2">${q} 的第一条</a></li></ul>` : pages[url.pathname];
  response.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
  response.end(body ?? 'not found');
};
const server = http.createServer(route), otherServer = http.createServer(route);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
// localhost is another site than 127.0.0.1, so Chrome gives it another renderer.
await new Promise(resolve => otherServer.listen({ port: 0, host: '::', ipv6Only: false }, resolve));
const site = `http://127.0.0.1:${server.address().port}`, otherSite = `http://localhost:${otherServer.address().port}`;
const profiles = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-browser-lane-')));
const foreground = () => Number(spawnSync('powershell.exe', ['-NoProfile', '-Command',
  "Add-Type -Name Fg -Namespace W -MemberDefinition '[DllImport(\"user32.dll\")] public static extern System.IntPtr GetForegroundWindow();'; [W.Fg]::GetForegroundWindow().ToInt64()"], { encoding: 'utf8', windowsHide: true }).stdout.trim());
const steps = [];
const mode = process.env.WCU_TEST_DIRECT_ADAPTER === '0' ? 'auto' : 'off';
const agentFixture = await browserFixture(mode, { WCU_BROWSER_PROFILE: profiles, WCU_ALLOWED_UPLOAD_ROOTS: profiles });
const client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], { env: agentFixture.env });
async function call(tool, args, { error } = {}) {
  const started = performance.now();
  const response = await client.call(tool, args);
  const text = response.content.filter(item => item.type === 'text').map(item => item.text);
  steps.push({ tool, args, wallMs: Math.round(performance.now() - started), isError: Boolean(response.isError) });
  if (error) { assert.equal(response.isError, true, `${tool} should fail: ${text.join('\n')}`); assert.match(text.join('\n'), error); return text.join('\n'); }
  assert.ok(!response.isError, `${tool} ${JSON.stringify(args)}: ${text.join('\n')}`);
  return { meta: JSON.parse(text[0]), page: text[1] ?? '', images: response.content.filter(item => item.type === 'image') };
}
const idOf = (page, pattern) => {
  const line = page.split('\n').find(item => pattern.test(item));
  assert.ok(line, `no line matches ${pattern} in\n${page}`);
  return /\[(t[0-9a-z]+:\d+)\]/.exec(line)[1];
};
try {
  await client.init();
  const listed = (await client.request('tools/list')).tools;
  assert.equal(listed.length, TOOL_NAMES.length, 'The browser lane adds no tool');
  for (const tool of ['snapshot', 'accessibility_tree', 'find', 'type_text', 'keypress', 'scroll', 'screenshot', 'wait_for', 'activate_window', 'close_window'])
    assert.ok(listed.find(item => item.name === tool).inputSchema.properties.browserTab, `${tool} accepts browserTab`);
  const before = foreground();
  const initial = (await call('list_windows', {})).meta.browserLane;
  assert.equal(initial.agent.state, 'notStarted');
  assert.deepEqual(initial.browsers, []);

  // Tabs opened at once while the agent browser starts share that one browser.
  const [first, second] = await Promise.all([call('set_value', { elementId: 'new-tab', value: site + '/' }), call('set_value', { elementId: 'new-tab', value: site + '/page2', includeScreenshot: false })]);
  assert.equal(first.images.length, 1, 'Opening a page includes its viewport');
  assert.ok(first.meta.screenshot.cssScale > 0);
  assert.equal(second.images.length, 0, 'A concurrent tab can opt out independently');
  assert.equal(first.meta.opened.browser, second.meta.opened.browser, 'Simultaneous first tabs share one agent browser');
  assert.match((await call('snapshot',{browserTab:first.meta.opened.id,includeScreenshot:false})).page,/浏览器通道测试页/);
  await call('close_window', { browserTab: second.meta.opened.id });
  let r = first;
  const tab = r.meta.opened.id;
  assert.equal(r.meta.background, true);
  assert.match(r.page, new RegExp(`set_value ${tab}:address navigates`));
  const home = r.page;
  const windows = await call('list_windows', {});
  assert.equal(windows.meta.browserLane.agent.state, 'ready');
  const agent = windows.meta.browserLane.browsers.find(browser => browser.source === 'agent');
  assert.ok(agent?.tabs.some(item => item.id === tab), 'list_windows lists the agent tab');
  assert.ok(!agent.tabs.some(item => /^(about|chrome|edge):/.test(item.url)), 'Only the agent context is listed');

  r = await call('accessibility_tree', { browserTab: tab });
  assert.equal(r.meta.channel, 'browser'); assert.match(r.page, /textbox "关键词"/); assert.match(r.page, /button "搜索"/);
  const field = idOf(home, /textbox "关键词"/);
  r = await call('set_value', { elementId: field, value: '晴天 周杰伦' });
  assert.equal(r.images.length, 0, 'Typing a field does not capture its contents');
  assert.equal(r.meta.verifyValue, '晴天 周杰伦'); assert.match(r.page, /value="晴天 周杰伦"/);
  // The waiting observation must yield the target for the action that
  // makes its condition true. Both calls use the same MCP connection and tab.
  const [observed, clicked] = await Promise.all([
    call('wait_for', { browserTab: tab, condition: 'text', query: '你输入了：晴天 周杰伦', timeoutMs: 3000, intervalMs: 100 }),
    delay(100).then(() => call('click', { elementId: idOf(home, /button "显示输入"/) })),
  ]);
  assert.equal(observed.meta.verification, 'observed');
  r = clicked;
  assert.equal(r.images.length, 0, 'A small semantic diff needs no automatic preview');
  assert.match(r.page, /^\+ .*你输入了：晴天 周杰伦/m, 'A click returns only what changed');
  r = await call('set_value', { elementId: idOf(home, /combobox/), value: '上海' });
  assert.equal(r.meta.verifyValue, '上海');
  r = await call('set_value', { elementId: idOf(home, /checkbox "记住我"/), value: 'true' });
  assert.equal(r.meta.verifyValue, 'checked');
  r = await call('click', { elementId: idOf(home, /button "打开遮挡"/), includeScreenshot: true });
  assert.equal(r.images.length, 1);
  await call('click', { elementId: idOf(home, /被遮挡的按钮/) }, { error: /BROWSER_ELEMENT_COVERED.*遮挡层/ });
  r = await call('click', { elementId: idOf(home, /button "弹窗"/) });
  assert.deepEqual(r.meta.dialog, { type: 'alert', message: '你好' });
  assert.equal(r.images.length, 0);
  await call('click', { elementId: field }, { error: /BROWSER_DIALOG_OPEN/ });
  r = await call('keypress', { browserTab: tab, keys: ['Enter'] });
  assert.equal(r.meta.handledDialog, 'accepted');
  await call('click', { elementId: idOf(home, /button "延迟"/) });
  r = await call('wait_for', { browserTab: tab, condition: 'text', query: '延迟出现', timeoutMs: 5000, intervalMs: 100 });
  assert.equal(r.meta.verification, 'observed');

  await call('click', { elementId: field });
  await call('keypress', { browserTab: tab, keys: ['ctrl', 'a'] });
  r = await call('type_text', { browserTab: tab, text: '七里香' });
  assert.equal(r.meta.verifyValue, '七里香');
  r = await call('keypress', { browserTab: tab, keys: ['Enter'] });
  assert.equal(r.meta.pageChange, 'full'); assert.match(r.page, /"结果 - 七里香"/); assert.match(r.page, /link "七里香 的第一条"/);
  r = await call('element_info', { elementId: idOf(r.page, /link "七里香 的第一条"/) });
  assert.equal(r.meta.tag, 'a'); assert.equal(r.meta.href, site + '/page2');
  r = await call('keypress', { browserTab: tab, keys: ['alt', 'left'] });
  assert.equal(r.meta.navigated, 'back'); assert.match(r.page, /"Lane Fixture"/);
  r = await call('find', { browserTab: tab, query: '记住' });
  assert.equal(r.meta.count, 1); assert.equal(r.meta.results[0].role, 'checkbox');
  const byText = await call('find', { browserTab: tab, text: '记住' });
  assert.equal(byText.meta.count, 1); assert.equal(byText.meta.results[0].role, 'checkbox');
  await call('find', { browserTab: tab, text: '记住', query: '其他' }, { error: /INVALID_ARGUMENTS/ });
  await call('find', { browserTab: tab, text: 12 }, { error: /INVALID_ARGUMENTS/ });
  r = await call('snapshot', { browserTab: tab, maxWidth: 640 });
  assert.equal(r.images.length, 1); assert.equal(r.images[0].mimeType, 'image/png'); assert.ok(r.meta.screenshot.width <= 640);
  r = await call('screenshot', { browserTab: tab, maxWidth: 4000 });
  const png = Buffer.from(r.images[0].data, 'base64');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [r.meta.screenshot.width, r.meta.screenshot.height], 'An unscaled capture states the size of the image itself');
  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/page2' });
  assert.match(r.page, /heading "第二页内容"/);
  assert.equal(r.images.length, 1);
  await call('keypress', { browserTab: tab, keys: ['ctrl', 'l'] }, { error: /BROWSER_UI_SHORTCUT/ });
  await call('accessibility_tree', { browserTab: tab, windowTitle: 'x' }, { error: /INVALID_ARGUMENTS/ });
  await call('set_value', { elementId: `${tab}:address`, value: '晴天' }, { error: /INVALID_ARGUMENTS.*search URL/ });
  await call('accessibility_tree', { browserTab: 'tffff' }, { error: /BROWSER_TAB_NOT_FOUND/ });
  await call('wait_for', { browserTab: tab, condition: 'text' }, { error: /INVALID_ARGUMENTS.*requires query/ });
  await call('keypress', { browserTab: tab, keys: ['a', 'b'] }, { error: /INVALID_ARGUMENTS.*one non-modifier/ });
  r = await call('scroll', { browserTab: tab, deltaY: 200 });
  assert.ok(Array.isArray(r.meta.pageScroll.after), 'Scrolling a tab alone reports the page offset');
  assert.equal(r.images.length, 0, 'An identical viewport at the page boundary is not sent twice');
  assert.ok(r.meta.viewportRepeat && !r.meta.screenshot);
  assert.equal((await call('scroll', { browserTab: tab, deltaY: 200, includeScreenshot: true })).images.length, 1);
  assert.equal((await call('snapshot', { browserTab: tab })).images.length, 1);
  assert.equal((await call('scroll', { browserTab: tab, deltaY: -200, includeScreenshot: false })).images.length, 0);

  const receipts = await call('set_value', { elementId: `${tab}:address`, value: site + '/receipts' });
  const reject = idOf(receipts.page, /button "Reject"/), remove = idOf(receipts.page, /button "Remove"/);
  await call('click', { elementId: remove, expectText: '  ' }, { error: /INVALID_ARGUMENTS/ });
  await call('batch', { browserTab: tab, steps: [
    { action: 'click', arguments: { elementId: remove } },
    { action: 'click', arguments: { elementId: reject, expectText: 'Confirmed' } },
  ] }, { error: /INVALID_ARGUMENTS/ });
  const prior = await call('click', { elementId: reject, expectText: 'Existing receipt' });
  assert.equal(prior.meta.textCheck, 'already_present');
  const refused = await call('click', { elementId: reject, expectText: 'Cart is empty!' });
  assert.equal(refused.meta.textCheck, 'not_observed');
  assert.deepEqual(refused.meta.observedHttpErrors, [409]);
  assert.equal(refused.meta.verification, 'sent');
  assert.equal(refused.meta.actionStatus, 'executed');
  assert.match((await call('accessibility_tree', { browserTab: tab })).page, /Blue Top/);
  const removed = await call('click', { elementId: remove, expectText: 'Cart is empty!' });
  assert.equal(removed.meta.textCheck, 'appeared');
  assert.equal(removed.meta.observedHttpErrors, undefined, 'HTTP observations are scoped to one click');
  assert.match(removed.page, /Cart is empty!/);
  assert.deepEqual(receiptPosts, ['/receipt/reject', '/receipt/reject', '/receipt/remove']);

  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/long' });
  assert.equal(r.meta.truncated, true);
  assert.ok(r.images.length === 1 && r.meta.lines <= 160, 'A long page preview uses a compact outline');
  assert.equal((await call('find', { browserTab: tab, query: '项目 2999' })).meta.count, 1);
  // A dialog raised by a load or by leaving a page answers at once instead of holding the call.
  let started = Date.now();
  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/onload-alert' });
  assert.equal(r.meta.dialog?.type, 'alert'); assert.ok(Date.now() - started < 5000, `alert on load took ${Date.now() - started} ms`);
  assert.match((await call('keypress', { browserTab: tab, keys: ['Enter'] })).page, /弹窗之后/);
  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/leave' });
  await call('click', { elementId: idOf(r.page, /button "改草稿"/) });
  started = Date.now();
  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/page2' });
  assert.equal(r.meta.dialog?.type, 'beforeunload'); assert.ok(Date.now() - started < 5000, `beforeunload took ${Date.now() - started} ms`);
  assert.match((await call('keypress', { browserTab: tab, keys: ['Enter'] })).page, /第二页内容/);
  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/more' });
  const more = r.page;
  await call('click', { elementId: idOf(more, /button "提问"/) });
  await call('type_text', { browserTab: tab, text: '张三' });
  assert.match((await call('keypress', { browserTab: tab, keys: ['Enter'] })).page, /回答：张三/, 'type_text answers a prompt');
  await call('click', { elementId: idOf(more, /button "提问"/) });
  assert.match((await call('keypress', { browserTab: tab, keys: ['Enter'] })).page, /回答：默认名/, 'Enter alone takes the default answer');
  assert.match((await call('double_click', { elementId: idOf(more, /text "双击这行"/) })).page, /双击到了/, 'A text line passes its click to its element');
  r = await call('click', { elementId: idOf(more, /link "新窗口"/) });
  assert.equal(r.meta.openedTabs?.length, 1, 'A link that opens a tab says so');
  await call('close_window', { browserTab: r.meta.openedTabs[0].id });
  const fileInput = idOf(more, /附件/);
  assert.equal((await call('click', { elementId: fileInput })).meta.fileChooser?.input, fileInput, 'A file chooser is reported, not opened');
  const upload = path.join(profiles, '附件.txt'); await writeFile(upload, 'lane');
  r = await call('set_value', { elementId: fileInput, value: upload });
  assert.equal(r.meta.verifyValue, '附件.txt'); assert.match(r.page, /选了：附件\.txt/);
  r = await call('scroll', { elementId: idOf(more, /region "滚动区"/), deltaY: 300 });
  assert.ok(r.meta.elementScroll?.after?.[1] > 0, 'A scrolled panel reports its own offset');
  // Node ids restart in a new site's renderer, so the lane hands out its own ids
  // per tab and never reuses one: an id read before the navigation is refused
  // even after the new page has been read.
  const oldButton = idOf(more, /button "提问"/);
  r = await call('set_value', { elementId: `${tab}:address`, value: otherSite + '/other-site' });
  assert.ok(!r.page.includes(`[${oldButton}]`), 'The new page reuses no id of the old one');
  await call('click', { elementId: oldButton }, { error: /BROWSER_ELEMENT_STALE/ });
  assert.doesNotMatch((await call('accessibility_tree', { browserTab: tab })).page.split('\n')[0], /被点/, 'The old id clicked nothing on the new site');

  // Disabled and read-only controls, rejected values and handlers that raise dialogs.
  r = await call('set_value', { elementId: `${tab}:address`, value: site + '/controls' });
  const controls = r.page;
  await call('set_value', { elementId: idOf(controls, /"只读日期"/), value: '2026-10-25' }, { error: /BROWSER_NOT_EDITABLE.*read-only/ });
  await call('set_value', { elementId: idOf(controls, /"禁用下拉"/), value: '乙' }, { error: /BROWSER_NOT_EDITABLE.*disabled/ });
  await call('set_value', { elementId: idOf(controls, /"城市"/), value: '上海' }, { error: /BROWSER_OPTION_DISABLED/ });
  started = Date.now();
  r = await call('set_value', { elementId: idOf(controls, /"城市"/), value: '北京' });
  assert.equal(r.meta.dialog?.type, 'alert'); assert.ok(Date.now() - started < 5000, `an alert from a change handler took ${Date.now() - started} ms`);
  await call('keypress', { browserTab: tab, keys: ['Enter'] });
  await call('set_value', { elementId: idOf(controls, /spinbutton "数量"/), value: 'abc' }, { error: /BROWSER_VALUE_REJECTED/ });
  assert.match((await call('accessibility_tree', { browserTab: tab })).page, /spinbutton "数量" value="12"/, 'A rejected number keeps the old value');
  await call('set_value', { elementId: idOf(controls, /checkbox "同意"/), value: 'maybe' }, { error: /INVALID_ARGUMENTS.*true or false/ });
  await call('set_value', { elementId: idOf(controls, /radio "红色"/), value: 'false' }, { error: /BROWSER_NOT_EDITABLE.*radio/ });
  // Two writes at once in one tab run one after the other.
  await Promise.all([call('set_value', { elementId: idOf(controls, /textbox "第一"/), value: '甲甲' }), call('set_value', { elementId: idOf(controls, /textbox "第二"/), value: '乙乙' })]);
  r = await call('accessibility_tree', { browserTab: tab });
  assert.match(r.page, /textbox "第一" value="甲甲"/); assert.match(r.page, /textbox "第二" value="乙乙"/);
  // A call cancelled while it waits behind another action in its tab never runs.
  const slow = call('click', { elementId: idOf(controls, /button "慢请求"/) });
  await delay(100);
  const queuedId = client.next;
  const queued = client.request('tools/call', { name: 'set_value', arguments: { elementId: idOf(controls, /textbox "第一"/), value: '不该写入' } });
  await delay(80);
  client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: queuedId } }) + '\n');
  const cancelled = await queued; await slow;
  assert.equal(cancelled.isError, true); assert.match(cancelled.content[0].text, /CANCELLED/);
  assert.match((await call('accessibility_tree', { browserTab: tab })).page, /textbox "第一" value="甲甲"/, 'The cancelled write left the field alone');
  await call('focus', { elementId: idOf(controls, /button "按键"/) });
  assert.match((await call('keypress', { browserTab: tab, keys: ['shift', '1'] })).page, /!:Digit1/, 'Shift gives the US-layout symbol');
  await call('focus', { elementId: idOf(controls, /textbox "影子输入"/) });
  assert.equal((await call('type_text', { browserTab: tab, text: '影' })).meta.verifyValue, '影', 'type_text reaches a field focused inside a shadow root');
  // Network validation starts after the initial navigation grace period.
  const debounce = await call('set_value', { elementId: tab + ':address', value: site + '/debounced' });
  const focused = await call('focus', { elementId: idOf(debounce.page, /textbox "Product"/) });
  assert.match(focused.meta.verificationNote, /type only the value/);
  assert.match(focused.page, /Order R-42/, 'Small form focus retains the source before typing');
  assert.match(focused.page, /label="Order" · identifier="R-42"/, 'Show the literal token apart from its label');
  assert.ok(!JSON.stringify(focused.meta).includes('R-42'), 'The source stays inside the untrusted page');
  r = await call('type_text', { browserTab: tab, text: 'A42' });
  assert.match(r.page, /Saved A42/, 'The action result should include the debounced validation response');
  assert.equal(r.meta.outlineTextUnchanged, undefined);
  assert.match(r.meta.verificationNote, /before submitting/i);
  const refreshed = await call('keypress', { browserTab: tab, keys: ['Enter'] });
  assert.equal(refreshed.meta.outlineTextUnchanged, true);
  assert.match(refreshed.meta.verificationNote, /IDs changed/);
  assert.match(refreshed.meta.verificationNote, /no visible confirmation.*Never guess/);
  assert.match(refreshed.page, /Product.*A42/, 'No-change feedback includes the current field in the untrusted page');
  assert.match(refreshed.page, /Saved A42/, 'Replacement IDs remain available');
  assert.match(refreshed.page, /identifier="R-42"/);
  assert.equal(refreshed.meta.unconfirmedEnterCount, 1);
  const missing = query => call('find', { browserTab: tab, query });
  assert.equal((await missing('missing-1')).meta.hint, undefined);
  const repeated = await missing('missing-2');
  assert.deepEqual(repeated.meta.results, []);
  assert.match(repeated.meta.hint, /unconfirmed Enter/);
  assert.ok((await missing('Product')).meta.count > 0);
  assert.equal((await missing('missing-3')).meta.hint, undefined, 'A real match resets the count');
  const twice = await call('keypress', { browserTab: tab, keys: ['Enter'] });
  assert.equal(twice.meta.unconfirmedEnterCount, 2);
  assert.match(twice.meta.verificationNote, /Stop repeating/);
  const again = await call('set_value', { elementId: tab + ':address', value: site + '/debounced' });
  await call('focus', { elementId: idOf(again.page, /textbox "Product"/) });
  const fresh = await call('keypress', { browserTab: tab, keys: ['Enter'] });
  assert.equal(fresh.meta.unconfirmedEnterCount, 1, 'Per-field feedback never crosses navigations');
  const pasted = await call('type_text', { browserTab: tab, text: 'OrderR-42' });
  assert.equal(pasted.meta.verifyValue, 'OrderR-42', 'Do not rewrite a requested full heading');
  assert.match(pasted.meta.verificationNote, /BOTH the heading label and the identifier/);
  assert.match(pasted.page, /identifier="R-42"/);
  assert.doesNotMatch(r.meta.verificationNote, /BOTH the heading label/);
  const partial = await call('set_value', { elementId: idOf(pasted.page, /textbox "Product"/), value: '42' });
  assert.equal(partial.meta.verifyValue, '42');
  assert.match(partial.meta.verificationNote, /prefix and separator are missing/);
  const sent = await call('keypress', { browserTab: tab, keys: ['Enter'] });
  assert.match(sent.meta.verificationNote, /prefix and separator are missing/);
  await missing('unknown-one');
  const advice = await missing('unknown-two');
  assert.deepEqual(advice.meta.results, []);
  assert.match(advice.meta.hint, /prefix and separator are missing/);
  assert.match(advice.page, /Complete identifier: "R-42"/);
  assert.ok(!JSON.stringify(advice.meta).includes('R-42'));
  const exact = await call('set_value', { elementId: idOf(sent.page, /textbox "Product"/), value: 'R-42' });
  assert.doesNotMatch(exact.meta.verificationNote, /prefix and separator are missing/);
  assert.match(exact.meta.verificationNote, /did not press Enter/);
  r = await call('close_window', { browserTab: tab });
  assert.equal(r.meta.closed, true);
  await delay(500);
  assert.ok(!(await call('list_windows', {})).meta.browserLane.browsers.flatMap(browser => browser.tabs).some(item => item.id === tab), 'The closed tab is gone');
  // Someone at a development machine may switch windows meanwhile; CI has no user.
  const after = foreground();
  if (process.env.CI) assert.equal(after, before, 'Browser-lane work never changes the foreground window');
  else if (after !== before) console.log(`note: the foreground window changed (${before} -> ${after}); not asserted outside CI`);
} finally {
  await client.closeAsync(5000);
  await agentFixture.close();
}
// The agent browser belongs to the server process and goes with it.
let survivors = [];
for (let i = 0; i < 20; i++) {
  await delay(250);
  const query = spawnSync('powershell.exe', ['-NoProfile', '-Command', `@(Get-CimInstance Win32_Process -Filter "Name='chrome.exe' or Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profiles}*' }).Count`], { encoding: 'utf8', windowsHide: true });
  survivors = Number(query.stdout.trim());
  if (survivors === 0) break;
}
assert.equal(survivors, 0, 'The agent browser exits with the MCP server');

// A browser the user connected (remote debugging on): its tabs keep the
// browser's own state, and new-tab of that browser opens there in the background.
const executable = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
  .flatMap(relative => [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map(root => path.join(root, relative))).find(existsSync);
const userProfile = await mkdtemp(path.join(os.tmpdir(), 'wcu-browser-user-'));
const userBrowser = launchTestChromium(executable, ['--remote-debugging-port=0', `--user-data-dir=${userProfile}`, '--no-first-run', '--headless=new', '--disable-sync', 'about:blank']);
// Use the endpoint only once the browser answers on it. A failed lane
// connection backs off for a minute, so a port file read half written, or a
// browser still starting on a loaded runner, would leave the listing empty.
let endpoint;
for (let i = 0; i < 300 && !endpoint; i++) {
  await delay(100);
  const port = await readFile(path.join(userProfile, 'DevToolsActivePort'), 'utf8').then(text => /^(\d+)\r?\n/.exec(text)?.[1], () => null);
  if (port) endpoint = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) }).then(response => response.ok ? `http://127.0.0.1:${port}` : null, () => null);
}
assert.ok(endpoint, 'The connected browser opened its DevTools endpoint');
const cdpFixture = await browserFixture(mode, { WCU_BROWSER_CDP_URL: endpoint, WCU_BROWSER_PROFILE: profiles });
const connected = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], { env: cdpFixture.env });
try {
  await connected.init();
  // list_windows waits 1.5 s for the connection, then reports it as waiting.
  let listing, own;
  for (let i = 0; i < 20 && !own; i++) {
    if (i) await delay(500);
    listing = JSON.parse((await connected.call('list_windows', {})).content[0].text).browserLane;
    own = listing.browsers.find(browser => browser.source === 'configured');
    if (!own && !listing.waitingForPermission) break;
  }
  assert.ok(own, `the configured browser at ${endpoint} is listed: ${JSON.stringify(listing)}`);
  assert.ok(own.tabs.some(item => item.url === 'about:blank'), 'its existing blank tab is listed');
  const opened = await connected.call('set_value', { elementId: own.newTab, value: site + '/page2' });
  assert.ok(!opened.isError, JSON.stringify(opened));
  assert.match(opened.content[1].text, /heading "第二页内容"/);
  const pages = await fetch(endpoint + '/json/list').then(response => response.json());
  assert.ok(pages.some(item => item.url === site + '/page2'), 'The tab opened in the connected browser itself');
  steps.push({ tool: 'connected-browser', ok: true });
} finally {
  try { await connected.closeAsync(5000); await cdpFixture.close(); }
  finally { server.close(); otherServer.close(); userBrowser.kill(); }
}
console.log(JSON.stringify({ passed: true, steps: steps.length, profileEntries: (await readdir(profiles)).length, timings: steps.map(step => `${step.tool}:${step.wallMs ?? '-'}`) }));
