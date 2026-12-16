// Real Chrome and Edge, isolated synthetic cookies; no personal profiles or desktop input.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const repo=path.resolve(import.meta.dirname,'..'), out=path.resolve(process.argv[2]);
fs.mkdirSync(out,{recursive:true});
const {McpTestClient}=await import(pathToFileURL(path.join(repo,'test/mcp-test-client.mjs')));
const {BrowserLane}=await import(pathToFileURL(path.join(repo,'mcp/browser.mjs')));
const site=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');if(req.url==='/set')res.setHeader('Set-Cookie',['persist=acceptance; Path=/; Max-Age=3600','session=acceptance; Path=/']);res.end(`<title>WCU local acceptance</title><h1>${req.headers.cookie||'EMPTY'}</h1><input aria-label="Name"><button onclick="document.querySelector('h2').textContent='DONE'">Submit</button><h2>READY</h2>`)});
await new Promise(r=>site.listen(0,'127.0.0.1',r));
const origin=`http://127.0.0.1:${site.address().port}`,results=[],clients=[];
async function server(app,dir,on=true,headless=true){const c=new McpTestClient(process.execPath,[path.join(repo,'mcp/server.mjs')],{env:{...process.env,WCU_BROWSER_PROFILE:dir,WCU_BROWSER_APP:app,WCU_BROWSER_SIGNIN:on?'1':'0',WCU_BROWSER_HEADLESS:headless?'1':'0',WCU_INDICATOR:'0',WCU_TEST_NO_TAKEOVER:'1'}});clients.push(c);await c.init();return c;}
async function call(c,tool,args){const r=await c.call('windows_computer_use_'+tool,args);if(r.isError)throw Error(JSON.stringify(r));return {meta:JSON.parse(r.content[0].text),page:r.content[1]?.text||''};}
async function open(c,p='/who'){return call(c,'set_value',{elementId:'new-tab',value:origin+p});}
async function end(c){c.child.stdin.end();for(let i=0;i<160&&c.child.exitCode===null&&c.child.signalCode===null;i++)await delay(100);if(c.child.exitCode===null&&c.child.signalCode===null)throw Error('shutdown timeout');}
async function check(name,fn){const start=Date.now();try{await fn();results.push({name,passed:true,ms:Date.now()-start});}catch(e){results.push({name,passed:false,error:e.message,ms:Date.now()-start});}console.log(JSON.stringify(results.at(-1)));fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));}
const assert=(b,m)=>{if(!b)throw Error(m)};
try{for(const app of ['chrome','edge']){
 const dir=path.join(out,app+'-sequential');
 let a,b;
 await check(app+' final headless task tab flushes before CLI exit', async () => {
   const profile = path.join(out, app+'-last-task-tab');
   const client = await server(app, profile);
   try {
     const first = (await open(client, '/set')).meta.opened.id;
     const second = (await open(client)).meta.opened.id;
     const { processId } = (await call(client, 'list_windows', {})).meta.browserLane.browsers.find(item => item.source === 'agent');
     assert(Number.isInteger(processId), 'Expected a real dedicated browser process');
     const closeTab = id => call(client, 'close_window', { browserTab: id });
     assert((await closeTab(first)).meta.closed, 'First task tab did not close');
     assert((await call(client, 'accessibility_tree', { browserTab: second })).page.includes('session=acceptance'), 'Sibling tab lost');
     assert((await closeTab(second)).meta.closed, 'Final task tab did not close');
     let exited = false;
     try { process.kill(processId, 0); } catch (error) { exited = error.code === 'ESRCH'; }
     assert(exited, 'Dedicated browser was still running after the last task tab closed');
   } finally { await client.closeAsync(10000); }
   const reopened = await server(app, profile);
   try {
     const { page } = await open(reopened);
     assert(page.includes('persist=acceptance') && page.includes('session=acceptance'), page);
   } finally { await reopened.closeAsync(10000); }
 });
 await check(app+' cookies initial',async()=>{a=await server(app,dir);await open(a,'/set');assert((await open(a)).page.includes('session=acceptance'),'session cookie missing');await end(a);});
 await check(app+' cookies restart', async () => {
   a = await server(app, dir);
   const { page, meta } = await open(a);
   assert(page.includes('persist=acceptance') && page.includes('session=acceptance'), page);
   const { browsers } = (await call(a, 'list_windows', {})).meta.browserLane;
   const tabs = browsers.filter(browser => browser.source === 'agent').flatMap(browser => browser.tabs);
   const appTabs = tabs.filter(tab => tab.url.startsWith(origin + '/'));
   assert(appTabs.length === 1 && appTabs[0].id === meta.opened.id, 'Restart restored an old application tab');
 });
 await check(app+' owner ends before sharer',async()=>{
   const owner = (await call(a, 'list_windows', {})).meta.browserLane.browsers.find(browser => browser.source === 'agent');
   b = await server(app, dir);
   const opened = (await open(b)).meta.opened;
   const listed = (await call(b, 'list_windows', {})).meta.browserLane.browsers;
   // Both clients have a /who tab. Track this client's opaque id, since
   // the first matching URL can belong to the client that is about to exit.
   const shared = listed.find(browser => browser.tabs.some(tab => tab.id === opened.id && tab.url === origin + '/who'));
   assert(shared && owner?.processId && shared.processId === owner.processId, 'clients do not share the browser');
   await end(a);
   const p = (await call(b, 'accessibility_tree', { browserTab: opened.id })).page;
   assert(p.includes('session=acceptance'), p);
 });
 if(b)await end(b).catch(()=>{});if(a&&a.child.exitCode===null)a.close();
 await check(app+' off then on',async()=>{const off=await server(app,dir,false);assert((await open(off)).page.includes('EMPTY'),'off inherited cookies');await end(off);const on=await server(app,dir);assert((await open(on)).page.includes('persist=acceptance'),'off erased kept cookies');await end(on);});
 await check(app+' simultaneous first start',async()=>{const both=await Promise.all([server(app,path.join(out,app+'-race')),server(app,path.join(out,app+'-race'))]);const r=await Promise.allSettled(both.map(c=>open(c)));for(const c of both)await end(c).catch(()=>{});assert(r.every(x=>x.status==='fulfilled'),JSON.stringify(r.map(x=>x.status==='rejected'?x.reason.message:x.value)));});
 await check(app+' visibility conflict preserves active session',async()=>{const d=path.join(out,app+'-visibility'),hidden=await server(app,d);await open(hidden,'/set');const original=await open(hidden),visible=await server(app,d,true,false);let rejected;try{await open(visible)}catch(e){rejected=e}assert(rejected?.message.includes('BROWSER_VISIBILITY_CONFLICT'),'silently reused hidden browser');assert((await call(hidden,'accessibility_tree',{browserTab:original.meta.opened.id})).page.includes('session=acceptance'),'original session affected');await end(visible);await end(hidden);});
 await check(app+' owner crash leaves active sharer usable',async()=>{const d=path.join(out,app+'-crash-shared'),owner=await server(app,d);await open(owner,'/set');const sharer=await server(app,d),tab=await open(sharer);owner.child.kill();await delay(4500);assert((await call(sharer,'accessibility_tree',{browserTab:tab.meta.opened.id})).page.includes('session=acceptance'),'shared tab lost after owner crash');await end(sharer);});
 await check(app+' crash cleanup and fresh cookie recovery',async()=>{const d=path.join(out,app+'-crash-last'),last=await server(app,d);await open(last,'/set');const browser=(await call(last,'list_windows',{})).meta.browserLane.browsers.find(x=>x.source==='agent'),pid=browser.processId;last.child.kill();const alive=()=>{try{process.kill(pid,0);return true}catch{return false}};for(let i=0;i<120&&alive();i++)await delay(100);assert(!alive(),'orphan browser not closed within 12 s');const recovered=await server(app,d);assert((await open(recovered)).page.includes('session=acceptance'),'fresh session cookie lost');await end(recovered);});
 await check(app+' idle owner respects sharer then closes',async()=>{const d=path.join(out,app+'-idle'),lane=new BrowserLane({env:{...process.env,WCU_BROWSER_PROFILE:d,WCU_BROWSER_APP:app,WCU_BROWSER_SIGNIN:'1',WCU_BROWSER_HEADLESS:'1'}});let sharer;try{await lane.run('set_value',{elementId:'new-tab',value:origin+'/set'},{});sharer=await server(app,d);const tab=await open(sharer);lane.lastUsed=Date.now()-11*60*1000;for(const browser of lane.browsers.values())browser.lastActivity=lane.lastUsed;await lane.closeIdleAgent();assert((await call(sharer,'accessibility_tree',{browserTab:tab.meta.opened.id})).page.includes('session=acceptance'),'idle owner closed active sharer');await end(sharer);await lane.closeIdleAgent();await delay(500);assert([...lane.browsers.values()].every(b=>b.cdp.closed),'last idle client did not close browser');}finally{await lane.shutdown();if(sharer&&sharer.child.exitCode===null)sharer.close()}});
 await check(app+' stale launch lock recovery',async()=>{const d=path.join(out,app+'-stale-lock');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(path.join(d,'kept-'+app+'.wcu-lock'),'999999999');const c=await server(app,d);await open(c);await end(c);});
 await check(app+' concurrent recovery keeps the new profile lock',async()=>{
   const directory=path.join(out,app+'-stale-lock-race');
   const profile=path.join(directory,'kept-'+app);
   const lock=profile+'.wcu-lock';
   fs.mkdirSync(lock,{recursive:true});
   fs.writeFileSync(path.join(lock,'owner-999999999-0000000000000000'),'');
   fs.mkdirSync(lock+'.pending-999999999-ab12CD');
   const contenders=await Promise.all([server(app,directory),server(app,directory),server(app,directory)]);
   try {
     const tabs=await Promise.all(contenders.map((client,index)=>open(client,'/race-'+index)));
     const endpoints=contenders.map(({child})=>fs.readFileSync(path.join(profile,'wcu-client-'+child.pid),'utf8'));
     assert(endpoints.every(endpoint=>endpoint===endpoints[0]&&endpoint.startsWith('ws+pipe:')),'Clients did not share one private browser endpoint');
     for (const [index,client] of contenders.entries()) {
       const page=await call(client,'accessibility_tree',{browserTab:tabs[index].meta.opened.id});
       assert(page.page.includes(origin+'/race-'+index),'Client lost its requested tab');
     }
   } finally {
     for (const client of contenders) await end(client);
   }
   assert(!fs.readdirSync(directory).some(name=>name.startsWith('kept-'+app+'.wcu-lock')),'A profile lock was left behind');
 });
 await check(app+' all shared clients idle then fresh reopen',async()=>{const d=path.join(out,app+'-all-idle'),lane=new BrowserLane({env:{...process.env,WCU_BROWSER_PROFILE:d,WCU_BROWSER_APP:app,WCU_BROWSER_SIGNIN:'1',WCU_BROWSER_HEADLESS:'1'}});let c;try{await lane.run('set_value',{elementId:'new-tab',value:origin+'/set'},{});c=await server(app,d);await open(c);const before=new Date(Date.now()-11*60*1000);fs.utimesSync(path.join(d,'kept-'+app,'wcu-client-'+c.child.pid),before,before);lane.lastUsed=before.getTime();for(const browser of lane.browsers.values())browser.lastActivity=lane.lastUsed;await lane.closeIdleAgent();await delay(500);assert([...lane.browsers.values()].every(b=>b.cdp.closed),'all-idle browser stayed open');assert((await open(c)).page.includes('session=acceptance'),'idle reopen lost cookie');await end(c);}finally{await lane.shutdown();if(c&&c.child.exitCode===null)c.close()}});
}}finally{for(const c of clients)if(c.child.exitCode===null&&c.child.signalCode===null)c.close();site.close();}
if(results.some(x=>!x.passed))process.exitCode=1;
