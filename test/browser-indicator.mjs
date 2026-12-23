// Real headless Chromium. Use --output=<directory> to save the rendered states.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { BrowserLane } from '../mcp/browser.mjs';
import { browserFixture } from './browser-fixture.mjs';
import '../extension/page-operations.js';

const output = process.argv.find(arg => arg.startsWith('--output='))?.slice(9);
if (output) await mkdir(output, { recursive: true });
const page = `<!doctype html><meta charset="utf-8"><link rel="icon" href="/own.svg">
<style>
  * {box-sizing:border-box} body {background:#eff4fa;color:#18354c;font:14px 'Microsoft YaHei',sans-serif;margin:32px 54px}
  main {background:white;padding:22px 28px;border-radius:16px;box-shadow:0 4px 14px #14325a0c}
  h1 {font-size:20px;margin:0 0 18px}label {color:#476078}input,button {font:inherit;border-radius:7px;height:40px}
  input {border:1px solid #b4c6d6;padding:0 12px;color:#18354c;display:block;width:100%;margin:7px 0 20px;outline:0;caret-color:transparent}
  footer {display:flex;align-items:center;justify-content:space-between;color:#698096;font-size:13px}
  button {color:white;background:#1753aa;border:none;font-weight:bold;width:136px}iframe {position:absolute;top:200vh}
</style>
<main><h1>订单查询</h1><label>客户名称<input value="华东商贸"></label>
<footer>本月订单 · 12 条记录<button>查询订单</button></footer></main><iframe></iframe>`;
const server = http.createServer((req, res) => {
  if (req.url === '/own.svg') { res.writeHead(204); res.end(); }
  else res.end(page);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const fixture = await browserFixture('off', { WCU_BROWSER_APP: process.env.WCU_TEST_CHROMIUM_APP ?? 'edge' });
const lane = new BrowserLane({ env: fixture.env });
try {
  const opened = await lane.run('set_value', { elementId: 'agent:new-tab', value: `http://127.0.0.1:${server.address().port}/` }, {});
  const tab = lane.tabs.get(opened.meta.opened.id);
  const send = (method, params = {}) => tab.browser.cdp.send(method, params, tab.sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: 560, height: 300, deviceScaleFactor: 2, mobile: false });
  const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: tab.mainFrameId, worldName: 'Indicator regression' });
  const evaluate = async (expression, contextId = executionContextId) => {
    const response = await send('Runtime.evaluate', { contextId: contextId || undefined, expression, returnByValue: true, awaitPromise: true });
    assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
    return response.result.value;
  };
  const screenshot = async name => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    if (name && output) await writeFile(path.join(output, `${name}.png`), Buffer.from(data, 'base64'));
    return data;
  };
  // Collect the closed root for the test only, without opening it to the page.
  await evaluate(`const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(options) { return globalThis.root = attach.call(this, options) };`);
  await evaluate(globalThis.wcuPageOperations.INDICATOR_SCRIPT);
  await evaluate(`Element.prototype.attachShadow = attach;
    const qs = selector => root.querySelector(selector);
    const freeze = time => { for (const a of qs('.layer').getAnimations({subtree:true})) { a.pause(); a.currentTime = time; } };
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const box = rect('button'), click = { x:box.x+box.width*.72, y:box.y+box.height/2, box, click:true };
    const show = point => __wcuStatus('working', point, {keepIcon:true});
    const visible = selector => Number(getComputedStyle(qs(selector)).opacity) > 0;
    const icon = () => document.querySelector('link[rel=icon]').getAttribute('href');`);
  assert.equal(await evaluate(`typeof __wcuStatus === 'undefined' && document.querySelector('[data-wcu-browser-status]').shadowRoot === null`, null), true);
  const clean = await screenshot();
  await evaluate('show(click); freeze(110)');
  assert.equal(await evaluate(`icon() === '/own.svg' && visible('.ring') && visible('.target') && __wcuIndicator().pointer`), true);
  assert.equal(await evaluate('document.elementFromPoint(click.x,click.y).tagName'), 'BUTTON');
  const active = await screenshot('click');
  assert.ok(active !== clean);
  await evaluate(`__wcuStatus('capture')`);
  assert.ok(await screenshot() === clean, 'The model screenshot must match the unmarked page pixel for pixel');
  await evaluate(`__wcuStatus('captured')`);
  assert.ok(await screenshot() === active, 'Restoration must not replay a click');
  await evaluate(`document.querySelector('input').focus(); show({x:0,y:0,kind:'input',focused:true}); freeze(300)`);
  assert.equal(await evaluate(`visible('.target.input') && __wcuIndicator().x === Math.round(rect('input').right-10)`), true);
  await screenshot('input');
  await evaluate(`show({x:0,y:0,kind:'scroll',page:true,deltaY:420}); freeze(100)`);
  assert.equal(await evaluate(`visible('.scroll') && !__wcuIndicator().pointer && !visible('.target') && !visible('.ring')`), true);
  await screenshot('scroll');
  await evaluate(`document.querySelector('iframe').focus({preventScroll:true}); show({x:0,y:0,kind:'input',focused:true})`);
  assert.equal(await evaluate(`__wcuIndicator().pointer || visible('.target')`), false);
  await evaluate(`show({x:100,y:140,kind:'scroll',deltaX:-100});freeze(80)`);
  assert.equal(await evaluate(`qs('.scroll').style.transform`), 'rotate(90deg)');
  await evaluate(`show({x:30,y:40,click:true});freeze(1550)`);
  assert.equal(await evaluate(`__wcuIndicator().x===30 && visible('.pointer') && Number(getComputedStyle(qs('.pointer')).opacity)<.6`), true);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await evaluate(`show(click);freeze(80)`);
  assert.equal(await evaluate(`['.pointer','.ring'].every(s=>qs(s).getAnimations().every(a=>a.effect.getKeyframes().every(f=>!f.transform)))`), true);
  await evaluate(`__wcuStatus('idle',null,{keepIcon:true})`);
  assert.equal(await evaluate(`!__wcuIndicator().pointer && !visible('.ring') && !visible('.target') && icon()==='/own.svg'`), true);
  await evaluate(`__wcuStatus('working',{x:30,y:60,click:false})`);
  assert.equal(await evaluate(`__wcuIndicator().badge && icon().startsWith('data:image/svg+xml')`), true);
  await evaluate(`__wcuStatus('idle')`);
  assert.equal(await evaluate('icon()'), '/own.svg');
  assert.equal(await evaluate(`qs('.edge') === null`), true, 'Personal browser feedback has no dedicated glow');
  await evaluate(`const edge = state => __wcuStatus(state, null, {dedicated:{accent:1}});
    document.querySelector('iframe').blur(); edge('working');`);
  assert.equal(await evaluate(`visible('.edge') && !qs('.panel,button,[tabindex]') && icon()==='/own.svg'`),true);
  assert.ok(await screenshot('edge') !== clean);
  await evaluate(`__wcuStatus('capture')`);
  assert.ok(await screenshot() === clean, 'The edge glow leaves no pixels in captures');
  await evaluate(`__wcuStatus('captured'); edge('settling')`);
  assert.equal(await evaluate(`Number(getComputedStyle(qs('.edge')).opacity)`),.24);
  await send('Emulation.setEmulatedMedia', {features:[{name:'prefers-color-scheme',value:'dark'},{name:'prefers-reduced-motion',value:'reduce'}]});
  assert.equal(await evaluate(`getComputedStyle(qs('.edge')).getPropertyValue('--a').trim()`),'#65daca');
  await screenshot('edge-dark');
  await evaluate(`edge('idle')`);
  assert.equal(await evaluate(`visible('.edge')`),false);
  await evaluate(`__wcuStatus('dispose')`);
  assert.equal(await evaluate(`!document.querySelector('[data-wcu-browser-status]') && icon()==='/own.svg'`),true);
  // Simulate takeover before the first painted frame. A zero offset must not
  // dispatch a second wheel event into the control under the viewport center.
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await evaluate(`window.wheels = 0; addEventListener('wheel', () => wheels++);
    const originalFrame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => {
      if (callback.name === 'tick') queueMicrotask(() => dispatchEvent(new WheelEvent('wheel')));
      return originalFrame(callback);
    }; true`, null);
  lane.showsIndicator = () => true;
  const takeover = await lane.run('scroll', { browserTab: tab.key, deltaY: 240 }, {});
  assert.equal(await evaluate('wheels', null), 1);
  assert.deepEqual(takeover.meta.pageScroll, { before: [0, 0], after: [0, 0] });
  console.log(JSON.stringify({ passed: true, click: true, input: true, scroll: true, takeover: true, reducedMotion: true, capture: true, icon: true, edge:true, output }));
} finally {
  await lane.shutdown();
  await new Promise(resolve => server.close(resolve));
  await fixture.close();
}
