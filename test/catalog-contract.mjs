import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {isHostTool,isDesktopTool,TOOL_CATALOG,TOOL_NAMES,LITE_TOOL_NAMES,DESKTOP_ONLY_TOOLS,BROWSER_CAPABLE_TOOLS,INPUT_ACTIONS,isQuietCall,isToolAvailableForComponents,toolAnnotations} from '../mcp/catalog.mjs';
import {McpTestClient} from './mcp-test-client.mjs';
assert.equal(isHostTool('click'), true);
assert.equal(isHostTool('mcp__cu-mcp__click'), true);
assert.equal(isHostTool('mcp__other__click'), false);
assert.equal(isHostTool('not_a_tool'), false);
assert.equal(isDesktopTool('tools'), false);
assert.equal(isDesktopTool('health'), false);
assert.equal(TOOL_NAMES.length,28);assert.equal(new Set(TOOL_NAMES).size,28);assert.equal(LITE_TOOL_NAMES.length,12);
assert.equal(DESKTOP_ONLY_TOOLS.size,3);assert.equal(BROWSER_CAPABLE_TOOLS.size,24);
assert.equal(isToolAvailableForComponents('launch_app',{computerUseEnabled:false,browserEnabled:true}),false);
assert.equal(isToolAvailableForComponents('set_value',{computerUseEnabled:false,browserEnabled:true}),true);
assert.equal(isToolAvailableForComponents('set_value',{computerUseEnabled:false,browserEnabled:false}),false);
assert.equal(isToolAvailableForComponents('tools',{computerUseEnabled:false,browserEnabled:false}),true);
assert(LITE_TOOL_NAMES.includes('screenshot'));
const backend=await readFile(new URL('../scripts/windows-uia.ps1',import.meta.url),'utf8');
const guard=backend.match(/if \(\$Action -in @\(([^)]+)\) -or \(Get-Prop \$inputObject 'activate' \$false\)\) \{\s+\$inputLease = Enter-DesktopInput/);
assert(guard,'Find the native input guard action list');
assert.deepEqual(guard[1].split(',').map(x=>x.trim().replaceAll("'",'')).sort(),[...INPUT_ACTIONS,'launch_app'].sort());
const cases=[
 ['click',{elementId:'uia:rt:1-2'},true],['click',{x:1,y:2},false],
 ['click',{elementId:'uia:rt:1-2',dispatch:'foreground'},false],
 ['click',{elementId:'t123:1'},true],['snapshot',{},true],['snapshot',{activate:true},false],
 ['launch_app',{target:'app.exe'},true],['launch_app',{target:'app.lnk'},false],
 ['launch_app',{target:'app.exe',arguments:'arg'},false],['type_text',{method:'clipboard'},false]
];
for(const [name,args,want]of cases)assert.equal(isQuietCall(name,args),want,name);
for(const mode of ['full','lite']){
 const env={...process.env,NODE_ENV:'test',WCU_TEST_NO_TAKEOVER:'1',WCU_TOOL_MODE:mode};delete env.WCU_ENABLED_TOOLS;
 const client=new McpTestClient(process.execPath,[path.resolve(import.meta.dirname,'../mcp/server.mjs')],{env});
 try{
   await client.init();const {tools}=await client.request('tools/list');
   assert.deepEqual(tools.map(x=>x.name).sort(),[...(mode==='full'?TOOL_NAMES:LITE_TOOL_NAMES)].sort());
   if (mode === 'full') {
    const extract = tools.find(tool => tool.name === 'extract_table');
    const bundle = tools.find(tool => tool.name === 'evidence_bundle');
    assert.deepEqual(extract.inputSchema.required, ['browserTab']);
    assert.deepEqual(bundle.inputSchema.required, ['browserTab', 'name']);
    assert.equal(extract.inputSchema.additionalProperties, false);
    assert.equal(bundle.inputSchema.additionalProperties, false);
   }
  // Neither obsolete names nor client display labels are wire aliases.
  for (const invalid of ['windows_computer_use_health', 'cu-mcp.health', 'mcp__cu-mcp__health']) {
   const result = await client.call(invalid, {});
   assert.equal(result.isError, true);
   assert.match(result.content[0].text, /Unknown tool/);
  }
  for(const tool of tools){
   assert.deepEqual(tool.annotations,toolAnnotations(tool.name));
   assert.equal(tool.annotations.readOnlyHint,TOOL_CATALOG.find(x=>tool.name===x.name).readOnly===true);
  }
 }finally{client.close()}
}
console.log(JSON.stringify({passed:true,tools:28,lite:12,oneActionCatalog:true,nativeActionParity:true,annotations:true,classificationCases:cases.length}));
