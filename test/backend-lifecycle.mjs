import { copyExtensionFixture } from './copy-extension-fixture.mjs';
import assert from 'node:assert/strict';
import {cp,mkdtemp,mkdir,copyFile,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {McpTestClient} from './mcp-test-client.mjs';
const source=fileURLToPath(new URL('../',import.meta.url));
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-public-test-'));
const clients=new Set();
const env={...process.env,NODE_ENV:'test',WCU_TEST_LEGACY_BACKEND:'1',WCU_TEST_NO_TAKEOVER:'1',WCU_INDICATOR:'0',
  WCU_WORK_MODE:'direct',LOCALAPPDATA:root,WINDOWS_CU_POWERSHELL:process.env.WINDOWS_CU_POWERSHELL||'powershell.exe'};
async function fixture(name,script,shortTimeout=false,extraEnv={}){
  const dir=path.join(root,name);await mkdir(path.join(dir,'mcp'),{recursive:true});await mkdir(path.join(dir,'scripts'));
  await copyExtensionFixture(dir);
  await cp(path.join(source,'mcp'),path.join(dir,'mcp'),{recursive:true});
  let server=await readFile(path.join(source,'mcp/server.mjs'),'utf8');
  // Only the deliberately stalled action gets an accelerated watchdog. Cold
  // worker startup/replacement must not be measured against a 1.5s hang budget.
  if(shortTimeout){
    const signature = 'function runBackend(action, args = {}, timeoutMs = 30000, request) {';
    assert.ok(server.includes(signature));
    server=server.replace(signature, signature + ' timeoutMs = action === "wait_for" && args.timeoutMs === 5000 ? 1500 : 15000;');
  }
  await writeFile(path.join(dir,'mcp/server.mjs'),server);
  if(!script) {
    for(const file of ['native-loader.ps1','wcu-data-paths.ps1']) await copyFile(path.join(source,'scripts',file),path.join(dir,'scripts',file));
    const native = await readFile(path.join(source,'scripts/windows-uia.ps1'),'utf8');
    const signature = 'param([string]$Action, [object]$inputObject = $null)';
    assert.ok(native.includes(signature));
    // Run the shipped persistent worker and loader with a deterministic wait
    // that never enumerates or inspects a window.
    script = native.replace(signature, signature + `
  if ($Action -ne 'wait_for') { throw 'Unexpected action in lifecycle fixture' }
  Start-Sleep -Milliseconds $inputObject.timeoutMs
  return @{ok=$true;action='wait_for'}
`);
  }
  await writeFile(path.join(dir,'scripts/windows-uia.ps1'),script);
  const client=new McpTestClient(process.execPath,[path.join(dir,'mcp/server.mjs')],{env:{...env,...extraEnv}});clients.add(client);await client.init();return client;
}
// Keep both participants alive through the concurrency checks, then release
// each scenario's server and PowerShell worker before starting the next one.
async function finish(client) {
  await client.closeAsync(5000);
  assert.equal(client.child.exitCode, 0, 'Fixture server must exit cleanly on EOF');
  clients.delete(client);
}
const call=(client,name,args={})=>client.request('tools/call',{name:'windows_computer_use_'+name,arguments:args});
const wait=(client,timeoutMs)=>call(client,'wait_for',{ nativeWindowHandle: 42, timeoutMs: Math.max(100, timeoutMs) });
const cancel=(client,id)=>client.child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}})+'\n');
try{
  const a=await fixture('real-a'),b=await fixture('real-b');
  const first = await wait(a,1);
  assert.equal(first.isError,undefined,JSON.stringify(first));
  assert.equal((await wait(b,1)).isError,undefined);
  for(let i=0;i<3;i++){
    const id=a.next,start=performance.now(),active=wait(a,6000),queued=wait(a,150),other=wait(b,50);
    await delay(100);cancel(a,id);
    const results=await Promise.all([active,queued,other]);assert.equal(results[0].isError,true);assert.equal(results[1].isError,undefined);assert.equal(results[2].isError,undefined);
    assert.ok(performance.now()-start<5000);
    assert.equal((await wait(a,1)).isError,undefined);
    const fresh=wait(a,50);cancel(a,id);assert.equal((await fresh).isError,undefined);
  }
  const pending=wait(a,150),id=a.next,queued=wait(a,1000);cancel(a,id);
  assert.equal((await queued).isError,true);assert.equal((await pending).isError,undefined);
  await Promise.all([finish(a),finish(b)]);
  console.log('PASS real wait cancellation, queue cancellation, stale cancellation and separate MCP process');
  const timed=await fixture('timeout',null,true);
  for(let i=0;i<3;i++){
    let result=await wait(timed,1);assert.equal(result.isError,undefined,JSON.stringify(result));
    result=await wait(timed,5000);assert.equal(result.isError,true,JSON.stringify(result));assert.match(result.content[0].text,/timed out after 1500ms/);
    result=await wait(timed,1);assert.equal(result.isError,undefined,JSON.stringify(result));
  }
  await finish(timed);
  console.log('PASS three timeout/replacement-worker recovery cycles');
  const slow=await fixture('slow-start',`param([switch]$Persistent)
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
Start-Sleep -Milliseconds 1800
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress));while($null -ne ($line=[Console]::In.ReadLine())) {
  $r=$line | ConvertFrom-Json
  Start-Sleep -Milliseconds $r.args.timeoutMs
  [Console]::WriteLine((@{id=$r.id;ok=$true} | ConvertTo-Json -Compress))
}
`,true);
  let slowResult=await wait(slow,1);assert.equal(slowResult.isError,undefined,JSON.stringify(slowResult));
  slowResult=await wait(slow,5000);assert.equal(slowResult.isError,true);assert.match(slowResult.content[0].text,/timed out after 1500ms/);
  slowResult=await wait(slow,1);assert.equal(slowResult.isError,undefined,JSON.stringify(slowResult));
  await finish(slow);
  console.log('PASS delayed cold startup and replacement, retaining the 1500ms stalled-action watchdog');
  const marker=path.join(root,'cleanup.txt');
  const script=`param([switch]$Persistent)\n[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress));while($null -ne ($line=[Console]::In.ReadLine())){\n$r=$line|ConvertFrom-Json\nif($r.action -eq 'click'){Start-Sleep -Milliseconds 500;[IO.File]::WriteAllText('${marker.replaceAll("'","''")}','released')}\n[Console]::WriteLine((@{id=$r.id;ok=$true}|ConvertTo-Json -Compress))\n}\n`;
  const input=await fixture('synthetic-input',script);
  assert.equal((await wait(input,1)).isError,undefined);
  // Deliver both requests together so indicator preparation cannot let the
  // later read overtake the input merely because stdio split the writes.
  input.child.stdin.cork();
  const inputId=input.next,start=performance.now(),action=call(input,'click',{x:1,y:2}),later=wait(input,1);
  input.child.stdin.uncork();
  await delay(100);cancel(input,inputId);assert.equal((await later).isError,undefined);assert.equal((await action).isError,true);
  assert.equal(await readFile(marker,'utf8'),'released');assert.ok(performance.now()-start>=450);
  assert.equal((await wait(input,1)).isError,undefined);
  await finish(input);
  console.log('PASS simulated input cleanup before worker retirement; no physical input sent');
  const idleScript = `param([switch]$Persistent)
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::ReadLine())) {
  $r=$line|ConvertFrom-Json
  [Console]::WriteLine((@{id=$r.id;ok=$true;workerPid=$PID}|ConvertTo-Json -Compress))
}
`;
  const idle = await fixture('idle', idleScript, false, { WCU_TEST_BACKEND_IDLE_MS:'400', WCU_BROWSER_ENABLED:'0' });
  const health = async () => JSON.parse((await call(idle,'health')).content[0].text);
  const oldWorker = (await health()).workerPid;
  assert.ok(Number.isInteger(oldWorker));
  for (let i=0; i<40; i++) {
    try { process.kill(oldWorker,0); } catch { break; }
    await delay(75);
  }
  assert.throws(() => process.kill(oldWorker,0), {code:'ESRCH'});
  assert.deepEqual(await idle.request('ping'), {});
  const newWorker = (await health()).workerPid;
  assert.ok(Number.isInteger(newWorker));
  assert.notEqual(newWorker,oldWorker);
  await finish(idle);
  console.log('PASS idle worker retirement, same MCP session, lazy replacement and stdin EOF');
}finally{
  await Promise.all([...clients].map(client=>client.closeAsync(5000)));
  assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.ok(path.basename(root).startsWith('wcu-public-test-'));
  await rm(root,{recursive:true,force:true});
}
