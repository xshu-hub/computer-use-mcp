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
  // Windows runners can default to reduced motion. Exercise both modes
  // explicitly so the fade and curve checks always run with animations on.
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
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
    // Pausing updates computed transforms before Chromium commits the layer.
    // Compare two painted frames, including the ring's antialiased edge.
    const painted = async () => {
      await Promise.all(qs('.layer').getAnimations({subtree:true}).map(a => a.ready));
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    };
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const box = rect('button'), click = { x:box.x+box.width*.72, y:box.y+box.height/2, box, click:true };
    const show = point => __wcuStatus('working', point, {keepIcon:true});
    const visible = selector => Number(getComputedStyle(qs(selector)).opacity) > 0;
    const icon = () => document.querySelector('link[rel=icon]').getAttribute('href');`);
  assert.equal(await evaluate(`typeof __wcuStatus === 'undefined' && document.querySelector('[data-wcu-browser-status]').shadowRoot === null`, null), true);
  const clean = await screenshot();
  await evaluate('show(click); freeze(110); painted()');
  assert.equal(await evaluate(`icon() === '/own.svg' && visible('.ring') && visible('.target') && __wcuIndicator().pointer`), true);
  assert.equal(await evaluate('document.elementFromPoint(click.x,click.y).tagName'), 'BUTTON');
  const active = await screenshot('click');
  assert.ok(active !== clean);
  await evaluate(`__wcuStatus('capture')`);
  assert.ok(await screenshot() === clean, 'The model screenshot must match the unmarked page pixel for pixel');
  await evaluate(`__wcuStatus('captured'); painted()`);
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
  // Seek Chromium's animation clock instead of sleeping between rapid actions.
  const motion = await evaluate(`(() => {
    const opacity = s => +getComputedStyle(qs(s)).opacity;
    const distance = () => {
      const {m41,m42} = new DOMMatrix(getComputedStyle(qs('.pointer')).transform);
      return Math.round(Math.hypot(m41 - click.x, m42 - click.y));
    };
    show(click); freeze(48);
    const ring48 = opacity('.ring'), distance48 = distance();
    freeze(96);
    const distance96 = distance();
    document.querySelector('input').focus();
    const input = {x:0,y:0,kind:'input',focused:true};
    show(input); freeze(200);
    const before = opacity('.target');
    show(input); freeze(0);
    const repeated = opacity('.target');
    freeze(870);
    __wcuStatus('settling',null,{dedicated:{accent:1}}); freeze(50);
    const settle50 = opacity('.pointer');
    freeze(310);
    const hidden = opacity('.pointer');
    show(click); freeze(24);
    const resume24 = opacity('.pointer');
    freeze(300);
    return {ring48,distance48,distance96,before,repeated,settle50,hidden,resume24,rested:distance()};
  })()`);
  assert.ok(motion.ring48 > .6 && motion.distance48 < 100 && motion.distance96 <= 1, JSON.stringify(motion));
  assert.ok(motion.before > .9 && Math.abs(motion.repeated - motion.before) < .01, 'Repeated typing keeps the field lit');
  assert.ok(motion.settle50 > 0 && motion.settle50 < 1 && motion.hidden === 0, 'A short pause fades to a clean rest');
  assert.ok(motion.resume24 > 0 && motion.resume24 < 1 && motion.rested <= 1, 'Restart fades in at the new point');
  if (output) await writeFile(path.join(output, 'motion.json'), JSON.stringify(motion, null, 2));
  assert.equal(await evaluate(`(() => {
    const field = rect('input');
    show({x:field.left+20,y:field.top+20,box:field,click:true});freeze(32);
    const ring = qs('.ring').getAnimations()[0];
    for (let i = 0; i < 20; ++i) show({x:0,y:0,kind:'input',focused:true});
    return visible('.ring') && qs('.ring').getAnimations()[0] === ring && ring.currentTime === 32 &&
      qs('.target').getAnimations().length === 1 && qs('.pointer').getAnimations().length <= 2;
  })()`), true, 'Typing in a clicked field preserves the in-flight pulse without replay or buildup');
  await evaluate(`show({x:40,y:80});freeze(60)`);
  assert.equal(await evaluate(`visible('.ring') || visible('.target')`), false, 'A different point clears prior effects');
  // Inspect actual transforms, not just the recorded destination. Seek the
  // compositor clock so sub-frame turns are repeatable even on a slow host.
  await evaluate(`const flight = () => qs('.pointer').getAnimations().find(a => 'transform' in a.effect.getKeyframes()[0]);
    const pose = () => {
      const m = new DOMMatrix(getComputedStyle(qs('.pointer')).transform);
      return {x:m.m41, y:m.m42, angle:Math.atan2(m.m12,m.m11)*180/Math.PI};
    };
    const seek = t => { const a = flight(); a.pause(); a.currentTime = t * a.effect.getTiming().duration; return pose(); };`);
  const curve = await evaluate(`(() => {
    const press = {x:440,y:80,click:true};
    show({x:40,y:80}); freeze(300);
    show(press);
    const ms = flight().effect.getTiming().duration;
    const peak = seek(1/3), mid = seek(.37);
    show({x:48,y:240,click:true});
    const start = seek(0), early = seek(.04);
    const animation = flight();
    for (let i=0; i<20; ++i) show({x:48,y:240,click:true});
    const kept = animation === flight() && qs('.pointer').getAnimations().length <= 2;
    const end = seek(1);
    show(press); freeze(5);
    const paused = pose();
    __wcuStatus('settling',null,{keepIcon:true}); freeze(0);
    const fadeStart = pose();
    return {ms,peak,mid,start,early,end,kept,paused,fadeStart};
  })()`);
  const apart = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
  assert.ok(curve.ms >= 22 && curve.ms <= 140, JSON.stringify(curve));
  assert.ok(Math.abs(curve.peak.y-56) < .2 && Math.abs(curve.peak.angle-9) < .1, JSON.stringify(curve));
  assert.ok(apart(curve.mid,curve.start)<.02 && Math.abs(curve.start.angle-curve.mid.angle)<.02,
    `Retarget from the in-flight pose: ${JSON.stringify(curve)}`);
  assert.ok(curve.early.x > curve.start.x && apart(curve.start,curve.early)<12 && curve.kept,
    'The incoming heading survives a reversal and repeated targets do not restart motion');
  assert.ok(apart(curve.end,{x:48,y:240})<.01 && Math.abs(curve.end.angle)<.01, 'The tip lands upright on the target');
  assert.ok(apart(curve.paused,curve.fadeStart)<.02 && Math.abs(curve.paused.angle-curve.fadeStart.angle)<.02,
    'An interruption fades in place without a turn');
  await evaluate(`show({x:40,y:80});freeze(300);show({x:440,y:80,click:true});seek(1/3);freeze(8);painted()`);
  const frozenPose = await evaluate('pose()');
  const moving = await screenshot('moving');
  await evaluate(`__wcuStatus('capture')`);
  assert.equal(await screenshot() === clean, true, 'No mid-flight feedback in agent captures');
  await evaluate(`__wcuStatus('captured'); painted()`);
  const restored = await screenshot('restored');
  assert.deepEqual(await evaluate('pose()'), frozenPose);
  assert.equal(restored === moving, true, 'A frozen turn survives capture unchanged');
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.deepEqual(await evaluate(`pose()`), {x:440,y:80,angle:0}, 'Reduced motion applies to an in-flight arrow immediately');
  await evaluate(`show(click);freeze(80)`);
  assert.equal(await evaluate(`['.pointer','.ring'].every(s=>qs(s).getAnimations().every(a=>a.effect.getKeyframes().every(f=>!f.transform)))`), true);
  await evaluate(`__wcuStatus('settling',null,{keepIcon:true})`);
  assert.equal(await evaluate(`visible('.pointer') || visible('.ring') || visible('.target')`), false, 'No motion on reduced-motion rest');
  await evaluate(`show(click)`);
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
  await evaluate(`show(click);__wcuStatus('dispose')`);
  assert.equal(await evaluate(`!document.querySelector('[data-wcu-browser-status]') && icon()==='/own.svg' &&
    !__wcuIndicator().pointer && qs('.layer').getAnimations({subtree:true}).length === 0`),true);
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
  console.log(JSON.stringify({ passed: true, click: true, input: true, scroll: true, takeover: true, reducedMotion: true, capture: true, icon: true, edge:true, motion, curve, output }));
} finally {
  await lane.shutdown();
  await new Promise(resolve => server.close(resolve));
  await fixture.close();
}
