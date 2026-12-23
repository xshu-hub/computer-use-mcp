// Real visible Chromium, isolated profile; page input never uses desktop input.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {setTimeout as delay} from 'node:timers/promises';
import {BrowserLane} from '../mcp/browser.mjs';
import {normalizeSettings,toolSelectionKey,browserRoutingInstructions} from '../mcp/settings.mjs';
import {stdioLaunchConfig} from '../mcp/stdio-config.mjs';
assert.equal(normalizeSettings({}).browserFirst,true);
assert.equal(normalizeSettings({}).browserVisible,true);
for(const key of ['browserFirst','browserVisible']) {
 assert.throws(()=>normalizeSettings({[key]:'false'}));
 assert.notEqual(toolSelectionKey({}),toolSelectionKey({[key]:false}));
}
assert.equal(stdioLaunchConfig({}).env.WCU_BROWSER_HEADLESS,'0');
assert.equal(stdioLaunchConfig({browserVisible:false}).env.WCU_BROWSER_HEADLESS,'1');
// The browser follows the Windows default, and sign-ins are off until the user turns them on.
assert.equal(normalizeSettings({}).browserApp,'default');
assert.equal(normalizeSettings({}).browserSignIn,false);
assert.equal(normalizeSettings({browserApp:'firefox'}).browserApp,'firefox');
assert.throws(()=>normalizeSettings({browserApp:'unknown-browser'}));
assert.throws(()=>normalizeSettings({browserSignIn:'true'}));
assert.notEqual(toolSelectionKey({}),toolSelectionKey({browserApp:'edge'}));
assert.notEqual(toolSelectionKey({}),toolSelectionKey({browserSignIn:true}));
assert.deepEqual([stdioLaunchConfig({}).env.WCU_BROWSER_APP,stdioLaunchConfig({}).env.WCU_BROWSER_SIGNIN],['default','0']);
assert.deepEqual([stdioLaunchConfig({browserApp:'chrome',browserSignIn:true}).env.WCU_BROWSER_APP,stdioLaunchConfig({browserApp:'chrome',browserSignIn:true}).env.WCU_BROWSER_SIGNIN],['chrome','1']);
assert.match(browserRoutingInstructions({}),/isolated dedicated browser without the user's sign-ins/);
assert.match(browserRoutingInstructions({browserSignIn:true}),/dedicated browser, whose profile is kept.*never type passwords.*sign in once in the dedicated browser window.*ask the user unless/);
assert.match(browserRoutingInstructions({browserSignIn:true}),/While the user's own browser is connected/);
assert.doesNotMatch(browserRoutingInstructions({browserSignIn:true,browserExtension:false,browserAttachUser:false}),/user's own browser/);
assert.match(browserRoutingInstructions({browserSignIn:true,browserVisible:false}),/window is hidden now/);
assert.match(browserRoutingInstructions({toolPreset:'lite'}),/new browser tab is unavailable/);
assert.doesNotMatch(browserRoutingInstructions({browserFirst:false}),/Browser-first policy/);
// The page records every mutation whose target is the agent's status element: the
// pointer must move without any the page can observe.
const page=url=>'<!doctype html><title>WCU 可见浏览器回归</title>'+(url.startsWith('/icon')?'<link rel="icon" href="/own.svg">':'')+
 '<label>名字<input></label><button style="padding:18px 36px;outline:none" onclick="document.title=document.querySelector(\'input\').value">确认</button><button onclick="alert(\'测试弹窗\')">弹窗</button>'+
 '<label>城市<select onchange="document.title=\'选了\'+this.value"><option value="bj">北京</option><option value="sh">上海</option><option value="sz" disabled>深圳</option></select></label><h1>'+url+'</h1>'+
 '<script>window.__seen=[];new MutationObserver(l=>{for(const m of l)if(m.target.nodeType===1&&m.target.hasAttribute("data-wcu-browser-status"))__seen.push(m.type+":"+m.attributeName)}).observe(document.documentElement,{subtree:true,attributes:true,childList:true,characterData:true})</script>';
const server=http.createServer((q,r)=>{if(q.url==='/own.svg'){r.setHeader('content-type','image/svg+xml');r.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#e8590c"/></svg>');return;}r.setHeader('content-type','text/html;charset=utf-8');r.end(page(q.url))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'wcu-visible-'));
let windowLease = false;
const lane=new BrowserLane({
 env:{...process.env,WCU_BROWSER_HEADLESS:'0',WCU_BROWSER_PROFILE:root},
 desktop:{async runTransaction(_target,_mode,_context,run){
   assert.equal(windowLease,false,'Simultaneous workspace launches must queue for the desktop');
   windowLease=true;
   try { await delay(80); return await run({}); }
   finally { windowLease=false; }
 }},
});
const site='http://127.0.0.1:'+server.address().port,checks=[];
const check=(name,value)=>{assert.ok(value,name);checks.push(name)};
const id=(text,label)=>{const line=text.split('\n').find(l=>l.includes(label));assert.ok(line,text);return /\[(t\w+:\d+)\]/.exec(line)[1]};
const isolated=async(tab,expression)=>{const {executionContextId}=await tab.browser.cdp.send('Page.createIsolatedWorld',{frameId:tab.mainFrameId,worldName:'WCU browser status'},tab.sessionId);return (await tab.browser.cdp.send('Runtime.evaluate',{contextId:executionContextId,expression,returnByValue:true},tab.sessionId)).result.value};
const state=tab=>isolated(tab,"(()=>{const h=document.querySelector('[data-wcu-browser-status]');return h&&{...globalThis.__wcuIndicator(),events:getComputedStyle(h).pointerEvents,aria:h.getAttribute('aria-hidden'),shadow:h.shadowRoot===null,icon:document.querySelector('link[rel~=\"icon\"]')?.getAttribute('href')??null}})()");
const main=async(tab,expression)=>(await lane.send(tab,'Runtime.evaluate',{expression,returnByValue:true})).result.value;
async function userClick(tab, right, bottom) {
 const point=await main(tab,`({x: innerWidth-${right}, y: innerHeight-${bottom}})`);
 for (const type of ['mousePressed','mouseReleased']) await lane.send(tab,'Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
}
// Sample the charcoal arrow below its tip. Require several close matches
// so the button lettering and antialiasing cannot pass on their own.
function pointerAt(base64,x,y,ratio){
 const png=Buffer.from(base64,'base64'),w=png.readUInt32BE(16),h=png.readUInt32BE(20),bpp=png[25]===6?4:3,parts=[];
 for(let o=8;o<png.length;){const n=png.readUInt32BE(o);if(png.toString('latin1',o+4,o+8)==='IDAT')parts.push(png.subarray(o+8,o+8+n));o+=12+n;}
 const raw=zlib.inflateSync(Buffer.concat(parts)),stride=w*bpp+1,rows=[];let prev=Buffer.alloc(w*bpp);
 for(let r=0;r<h;r++){const f=raw[r*stride],line=Buffer.from(raw.subarray(r*stride+1,(r+1)*stride));
  for(let i=0;i<line.length;i++){const a=i>=bpp?line[i-bpp]:0,b=prev[i],c=i>=bpp?prev[i-bpp]:0,p=a+b-c;
   line[i]=(line[i]+(f===1?a:f===2?b:f===3?(a+b)>>1:f===4?(Math.abs(p-a)<=Math.abs(p-b)&&Math.abs(p-a)<=Math.abs(p-c)?a:Math.abs(p-b)<=Math.abs(p-c)?b:c):0))&255;}
  rows.push(prev=line);}
 let matches=0;
 for(let dy=4;dy<=14;dy+=2)for(let dx=1;dx<=7;dx+=2){const px=Math.round((x+dx)*ratio),py=Math.round((y+dy)*ratio);if(px>=w||py>=h)continue;const [R,G,B]=rows[py].subarray(px*bpp,px*bpp+3);if(Math.abs(R-23)<9&&Math.abs(G-32)<9&&Math.abs(B-50)<9)matches++;}
 return matches>=4;
}
try {
 const [first, ...siblings] = await Promise.all(Array.from({ length: 4 }, () =>
   lane.run('set_value', { elementId: 'new-tab', value: site }, {})));
 const tab = lane.tabs.get(first.meta.opened.id);
 check('visible default browser',!tab.browser.headless);
 check('visible window requests the blue-grey theme',lane.agentChild.spawnargs.includes('--install-autogenerated-theme=191,211,223'));
 const window=await tab.browser.cdp.send('Browser.getWindowForTarget',{targetId:tab.targetId});
 for (const sibling of siblings) {
   const other = lane.tabs.get(sibling.meta.opened.id);
   const bounds = await tab.browser.cdp.send('Browser.getWindowForTarget', { targetId: other.targetId });
   assert.equal(bounds.windowId, window.windowId, 'Concurrent first tabs share one visible window');
   await lane.run('close_window', { browserTab: other.key }, {});
 }
 check('normal visible window',window.bounds.windowState==='normal' && window.bounds.width>0 && window.bounds.height>0);
 if(process.env.WCU_TEST_WINDOW_X) check('requested monitor',Math.abs(window.bounds.left-Number(process.env.WCU_TEST_WINDOW_X))<100);
 let s=await state(tab);
 check('the indicator leaves an unbranded tab alone',['working','settling'].includes(s.state)&&!s.badge&&s.icon===null);
 check('the indicator has no interactive binding',await isolated(tab,'typeof globalThis.__wcuPanelEvent')==='undefined');
 check('status layer is noninteractive and hidden from AX',s.events==='none'&&s.aria==='true'&&s.shadow===true);
 const hostNode=(await lane.send(tab,'DOM.describeNode',{objectId:(await lane.send(tab,'Runtime.evaluate',{expression:"document.querySelector('[data-wcu-browser-status]')"})).result.objectId})).node.backendNodeId;
 const ax=(await lane.send(tab,'Accessibility.getFullAXTree',{})).nodes.filter(node=>node.backendDOMNodeId===hostNode);
 check('the status layer is not in the accessibility tree',ax.every(node=>node.ignored));
 check('page JS cannot access isolated controller',await main(tab,'typeof globalThis.__wcuStatus')==='undefined');
 await delay(1100);s=await state(tab);
 check('the pointer rests between calls',s.state==='settling'&&!s.badge&&s.icon===null&&!s.pointer);
 await lane.run('set_value',{elementId:id(first.text,'名字'),value:'中文可见测试'},{});
 const confirm=id(first.text,'确认');
 await lane.run('click',{elementId:confirm},{});
 check('typed and clicked',await main(tab,'document.title')==='中文可见测试');
 s=await state(tab);
 const box=await main(tab,"(()=>{const r=[...document.querySelectorAll('button')].find(b=>b.textContent==='确认').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()");
 check('pointer marks the click',s.pointer&&Math.abs(s.x-box[0])<2&&Math.abs(s.y-box[1])<2);
 const ratio=await main(tab,'devicePixelRatio');
 await delay(250); // The visual pointer can trail the actual click by up to 220 ms.
 const direct=(await lane.send(tab,'Page.captureScreenshot',{format:'png'})).data;
 check('pointer is drawn on the page',pointerAt(direct,s.x,s.y,ratio));
 const shot=await lane.run('screenshot',{browserTab:tab.key,maxWidth:4000},{});
 check('screenshots leave the pointer out',!pointerAt(shot.screenshot.base64,s.x,s.y,shot.screenshot.cssScale??1)&&!(await state(tab)).capture);
 check('page observers never see the indicator',(await main(tab,'__seen.join(",")'))==='');
 const pendingRequest={};
 const waiting=lane.run('wait_for',{browserTab:tab.key,query:'never-present',condition:'text',appear:true,timeoutMs:4000,intervalMs:100},pendingRequest).catch(e=>e);
 await delay(300);check('working while a call runs',(await state(tab)).state==='working');
 pendingRequest.cancelled=true;await waiting;await delay(100);
 check('a cancelled call ends feedback at once',(await state(tab)).state==='idle');
 const city=id(first.text,'option "上海"');
 const chose=await lane.run('click',{elementId:city},{});
 check('clicking a drop-down option chooses it',chose.meta.chose==='上海'&&await main(tab,'document.title')==='选了sh'&&await main(tab,'document.querySelector("select").value')==='sh');
 await assert.rejects(lane.run('click',{elementId:id(first.text,'option "深圳"')},{}),/BROWSER_OPTION_DISABLED/);
 checks.push('a disabled option is refused');
 lane.seriesActive=()=>true;
 await lane.run('set_value',{elementId:tab.key+':address',value:site+'/icon'},{});
 s=await state(tab);
 check('navigation preserves the site icon',s.state==='working'&&s.icon==='/own.svg');
 await delay(3300);
 check('an active series can rest without flashing the favicon',(await state(tab)).state==='settling');
 lane.seriesActive=()=>false;await delay(1400);s=await state(tab);
 check('the favicon remains untouched',s.state==='settling'&&s.icon==='/own.svg');
 const opened=await lane.run('tree',{browserTab:tab.key},{});
 await lane.run('click',{elementId:id(opened.text,'弹窗')},{});
 check('dialog detected',!!tab.dialog);
 await lane.run('keypress',{browserTab:tab.key,keys:['ENTER']},{});
 check('indicator back after the dialog',!tab.dialog&&(await state(tab)).state==='working');
 await delay(2900);
 const second=await lane.run('set_value',{elementId:'new-tab',value:site+'/second'},{});
 const secondTab=lane.tabs.get(second.meta.opened.id);
 check('the previous tab stays quiet',(await state(secondTab)).state==='working'&&(await state(tab)).state==='settling');
 // The second tab opened in the background: it does not paint, and a single
 // capture there never answered before.
 await main(secondTab,"document.body.style.background='rgb(0,140,0)'");
 let started=Date.now();
 const background=await lane.run('screenshot',{browserTab:secondTab.key,maxWidth:1000},{});
 check('background tab screenshot',!!background.screenshot&&Date.now()-started<12000);
 // X-19: a minimized window paints nothing new; the capture still answers and
 // the window stays minimized.
 await lane.run('set_value',{elementId:secondTab.key+':address',value:site+'/minimized'},{});
 const {windowId}=await tab.browser.cdp.send('Browser.getWindowForTarget',{targetId:secondTab.targetId});
 await tab.browser.cdp.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'minimized'}});
 await delay(1200);
 await main(secondTab,"document.body.style.background='rgb(200,0,0)'");
 started=Date.now();
 const minimized=await lane.run('screenshot',{browserTab:secondTab.key,maxWidth:1000},{});
 const after=(await tab.browser.cdp.send('Browser.getWindowForTarget',{targetId:secondTab.targetId})).bounds.windowState;
 check('minimized window screenshot answers and the window stays minimized',!!minimized.screenshot&&Date.now()-started<12000&&after==='minimized');
 const activated=await lane.run('activate_window',{browserTab:secondTab.key},{});
 const restored=await tab.browser.cdp.send('Browser.getWindowForTarget',{targetId:secondTab.targetId});
 check('activation restores a minimized window',activated.meta.restored && restored.bounds.windowState!=='minimized');
 const workspaces=Array.from({length:4},(_,i)=>({connectionId:'visible',principal:'fixture',browserSession:'agent-'+i}));
 const openNamed=context=>lane.run('set_value',{elementId:'agent:new-tab',value:site+'/named'},context);
 const initial=await openNamed(workspaces[0]);
 const namedTab=(page,index)=>lane.workspaces.lookup(page.meta.opened.id,lane.workspaces.workspace(workspaces[index],false));
 const inspectWindow=async tab=>(await tab.browser.cdp.send('Browser.getWindowForTarget',{targetId:tab.targetId})).bounds;
 const originalBounds=await inspectWindow(namedTab(initial,0));
 const pages=[initial,...await Promise.all(workspaces.slice(1).map(openNamed))];
 const sessionBounds=await Promise.all(pages.map(namedTab).map(inspectWindow));
 assert.deepEqual(sessionBounds[0],originalBounds,'Additional sessions must leave the existing window in place');
 const fits=await main(namedTab(initial,0),'screen.availWidth>=1600 && screen.availHeight>=900');
 if(fits && !process.env.WCU_TEST_WINDOW_X){
   for(const bounds of [window.bounds,...sessionBounds])assert.deepEqual([bounds.width,bounds.height],[1600,900]);
   checks.push('Default and four named windows start at 1600x900');
 }
 checks.push('Parallel sessions preserve the first window position and size');
 check('named agents inherit visible mode',pages.every(page=>page.meta.opened.headless===false));
 const accents=pages.map(namedTab).map(tab=>lane.workspaceAccent(tab));
 assert.equal(new Set(accents).size,4);
 const cornerTab=namedTab(initial,0), browserTab=initial.meta.opened.id;
 await main(cornerTab,`const corner=document.createElement('button');corner.textContent='Corner';corner.style='position:fixed;bottom:34px;right:60px;width:40px;height:40px';window.hits=0;corner.onclick=()=>hits++;document.body.append(corner)`);
 const behind=await lane.run('snapshot',{browserTab},workspaces[0]);
 await lane.run('click',{elementId:id(behind.text,'Corner')},workspaces[0]);
 await userClick(cornerTab,80,54);
 check('both agent and user clicks reach the lower-right corner',await main(cornerTab,'window.hits')===2);
 for(const [i,page] of pages.entries()){
   const browserTab=page.meta.opened.id;
   const target=await lane.resolveTarget('snapshot',{browserTab},workspaces[i]);
   assert.equal(target.visible,true);
   await lane.run('close_window',{browserTab},workspaces[i]);
 }
 console.log(JSON.stringify({passed:true,checks,profile:root,window,sessionBounds,minimizedCaptureMs:Date.now()-started},null,2));
} finally {await lane.shutdown();server.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5})}
