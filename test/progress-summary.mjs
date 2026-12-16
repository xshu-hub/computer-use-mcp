import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createHttpSummaryProvider,
  createProgressSummarizer,
  createSamplingSummaryProvider,
  resolveSummaryProvider,
  summaryInput,
  SUMMARY_MAX_TOKENS,
  SUMMARY_FIRST_DELAY_MS,
  SUMMARY_INPUT_CHARS,
} from '../mcp/progress-summary.mjs';
import { createActivityTracker, installActivity, PLAN_REQUIRED } from '../mcp/activity.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {DEFAULT_SETTINGS,normalizeSettings} from '../mcp/settings.mjs';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const settle=async()=>{await flush();await flush();};
const owner=()=>({id:'a',turn:1,session:{id:'a'},progress:{step:2,status:'thinking',tool:'',reasoning:'Inspecting the settings page.',reply:'',
  steps:[{step:2,actions:[{label:'读取页面内容',state:'done'}],reasoning:'Inspecting the settings page.',reply:''}]}});
assert.equal(DEFAULT_SETTINGS.progressOverlayMode,'source');
assert.throws(()=>normalizeSettings({progressOverlayMode:'invalid'}),/progressOverlayMode/);
let settings={...DEFAULT_SETTINGS,progressOverlayEnabled:true},clock=1000,calls=[],lookups=0,changes=0;
const item=owner();
const summary=createProgressSummarizer({get:()=>{lookups++;throw Error('No model in source mode');}},{
  getSettings:()=>settings,now:()=>clock,onChange:()=>changes++,request:async(_ctx,session,input,signal)=>{
    calls.push({session,input,signal});return '正在查看设置页面。';
  }});
summary.update(item);clock+=20000;summary.update(item);await settle();
assert.equal(calls.length,0);assert.equal(lookups,0);assert.equal(item.progress.displayMode,'source');
settings={...settings,progressOverlayMode:'summary'};summary.update(item);assert.equal(calls.length,0,'The first summary waits briefly for material');
clock+=SUMMARY_FIRST_DELAY_MS;summary.update(item);await settle();
assert.equal(calls.length,1);assert.equal(item.progress.summary,'正在查看设置页面。');assert.equal(changes,1);
assert.deepEqual(item.progress.summaries,[{step:2,text:'正在查看设置页面。',final:false}]);
assert.match(calls[0].input,/第 2 步：读取页面内容/);
assert.match(summaryInput({...item.progress,intent:'The user wants the settings page checked.'}),/任务开头的模型输出：The user wants the settings page checked\./,'The summary sees how the model understood the task');
clock+=20000;summary.update(item);await settle();assert.equal(calls.length,1,'Identical input is not summarized again');
item.progress.steps[0].reasoning=item.progress.reasoning='x'.repeat(5000);item.progress.privateArguments='SECRET_TOOL_ARGUMENTS';
summary.update(item);await settle();assert.equal(calls.length,2);
assert.ok(calls[1].input.length<=SUMMARY_INPUT_CHARS);assert.ok(!calls[1].input.includes('SECRET'));
// A new step keeps the last summary on screen and cannot bypass the interval.
item.progress.step=3;item.progress.steps.push({step:3,actions:[{label:'滚动页面',state:'running'}],reasoning:'Next page',reply:''});
clock+=1000;summary.update(item);clock+=1000;summary.update(item);await settle();
assert.equal(calls.length,2,'A new step cannot bypass the interval');assert.equal(item.progress.summary,'正在查看设置页面。','A new step keeps the last summary');
clock+=8000;summary.update(item);await settle();assert.equal(calls.length,3);assert.match(calls[2].input,/第 3 步：滚动页面（进行中）/);
// The end of the turn gets one final summary at once, whatever the interval.
item.progress.status='done';item.progress.steps.at(-1).reply='已经到底。';summary.update(item);await settle();
assert.equal(calls.length,4);assert.match(calls[3].input,/任务状态：已完成/);assert.match(calls[3].input,/给用户的回复：已经到底。/);
assert.equal(item.progress.summaryFinal,true);clock+=60000;summary.update(item);await settle();assert.equal(calls.length,4,'One final summary per turn');
settings={...settings,progressOverlayEnabled:false};summary.update(item);clock+=20000;summary.update(item);
assert.equal(item.progress.displayMode,'source');assert.equal(calls.length,4);summary.close();
// Long histories drop their oldest steps first and stay within the bound.
const long={step:40,status:'acting',steps:Array.from({length:30},(_,i)=>({step:i+1,actions:[{label:'滚动页面',state:'done'}],reasoning:'y'.repeat(300),reply:''}))};
const bounded=summaryInput(long);assert.ok(bounded.length<=SUMMARY_INPUT_CHARS);assert.match(bounded,/第 30 步/);assert.ok(!bounded.includes('第 1 步：'));

// One request per turn is in flight. A new step does not cancel it (its answer
// still describes the turn); a different turn, source mode, closing the
// overlay or the final summary does, and the stale answer is discarded.
let pending=[],mode={...DEFAULT_SETTINGS,progressOverlayEnabled:true,progressOverlayMode:'summary'};
const slow=createProgressSummarizer({}, {getSettings:()=>mode,intervalMs:0,initialDelayMs:0,
  request:(_ctx,session,input,signal)=>new Promise(resolve=>pending.push({session,input,signal,resolve}))});
const a=owner();slow.update(a);await settle();slow.update(a);assert.equal(pending.length,1);
a.progress.step=3;a.progress.steps.push({step:3,actions:[],reasoning:'more',reply:''});slow.update(a);await settle();
assert.equal(pending[0].signal.aborted,false,'A new step keeps the running request');assert.equal(pending.length,1);
pending[0].resolve('第 2 步的总结');await settle();assert.equal(a.progress.summary,'第 2 步的总结');assert.equal(a.progress.summaryStep,2);
slow.update(a);await settle();assert.equal(pending.length,2);
mode={...mode,progressOverlayMode:'source'};slow.update(a);assert.equal(pending[1].signal.aborted,true);
pending[1].resolve('STALE_MODE');await settle();assert.equal(a.progress.summary,'');
mode={...mode,progressOverlayMode:'summary'};slow.update(a);await settle();assert.equal(pending.length,3);
a.progress.status='done';slow.update(a);assert.equal(pending[2].signal.aborted,true,'The final summary replaces a running one');await settle();assert.equal(pending.length,4);
pending[2].resolve('STALE_RUNNING');pending[3].resolve('结果总结');await settle();
assert.equal(a.progress.summary,'结果总结');assert.equal(a.progress.summaryFinal,true);
const b={...owner(),id:'b',session:{id:'b'}};slow.update(b);await settle();assert.equal(pending.length,5);
slow.update(undefined);assert.equal(pending[4].signal.aborted,true);pending[4].resolve('STALE_TURN');await settle();assert.equal(b.progress.summary,'');
const c={...owner(),id:'c',session:{id:'c'}};slow.update(c);await settle();
mode={...mode,progressOverlayEnabled:false};slow.update(c);assert.equal(pending[5].signal.aborted,true);slow.close();

let timeoutChanges=0;
const timed=createProgressSummarizer({}, {getSettings:()=>({progressOverlayMode:'summary'}),initialDelayMs:0,timeoutMs:15,
  request:()=>new Promise(()=>{}),onChange:()=>timeoutChanges++});
const timedOwner=owner();timed.update(timedOwner);await new Promise(resolve=>setTimeout(resolve,40));
assert.equal(timedOwner.progress.summaryStatus,'unavailable');assert.equal(timeoutChanges,1);timed.close();
let failures=0;
const failed=createProgressSummarizer({}, {getSettings:()=>({progressOverlayMode:'summary'}),initialDelayMs:0,intervalMs:0,
  request:async()=>{failures++;throw Error('No quota');}});
const failedOwner=owner();failed.update(failedOwner);await settle();failed.update(failedOwner);await settle();
assert.equal(failures,1);assert.equal(failedOwner.progress.summaryStatus,'unavailable');failed.close();

// The real activity owner supplies only its own bounded stream; an auxiliary
// summary does not get appended as a new agent message or renew the idle lease.
const root=await mkdtemp(path.join(os.tmpdir(),'wcu-progress-summary-'));
const activityFile=path.join(root,'activity.json'),handlers={},disposers=[];let requested=0;
let liveSettings={...DEFAULT_SETTINGS,progressOverlayEnabled:true};
installActivity({on:(name,fn)=>handlers[name]=fn,effect:fn=>disposers.push(fn()),logger:{error:error=>{throw error;}}},activityFile,
  {getSettings:()=>liveSettings,summaryOptions:{initialDelayMs:0,intervalMs:0,request:async(_ctx,_session,input)=>{
    requested++;assert.ok(!input.includes('OTHER_SESSION_SECRET'));return '正在检查页面。';
  }}});
const session={id:'activity'},agent={session,phase:{kind:'running',turn:1}};
try{
  await handlers['tools/execute']({name:'windows_computer_use_snapshot',agent,arguments:{private:'SECRET'}},async()=>true);
  assert.equal(requested,0);
  handlers['session/event']({id:'other'},{type:'assistant/chunk',data:{turn:1,chunk:{type:'text-delta',text:'OTHER_SESSION_SECRET'}}});
  liveSettings={...liveSettings,progressOverlayMode:'summary'};
  await handlers['tools/execute']({name:'windows_computer_use_wait',agent},async()=>true);await settle();
  assert.ok(requested>0);assert.equal(JSON.parse(await readFile(activityFile,'utf8')).progress.summary,'正在检查页面。');
  assert.ok(!(await readFile(activityFile,'utf8')).includes('SECRET'),'Call arguments never reach the overlay data');
  const before=requested;handlers['session/event'](session,{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}});await settle();
  const ended=JSON.parse(await readFile(activityFile,'utf8'));
  assert.equal(ended.active,false);assert.equal(ended.progress.status,'done');assert.ok(ended.lingerUntil>Date.now(),'The finished state lingers');
  assert.equal(requested,before+1,'The end of the turn asks for one final summary');
}finally{for(const dispose of disposers)dispose?.();}

// While a reply streams the file keeps its last 1200 characters; when the
// turn finishes, a longer final reply is shown from its start with "…" at the end.
{
  const file=path.join(root,'reply-start.json'),on={},stops=[];
  installActivity({on:(name,fn)=>on[name]=fn,effect:fn=>stops.push(fn()),logger:{error:error=>{throw error;}}},file,{getSettings:()=>({...DEFAULT_SETTINGS,progressOverlayEnabled:true})});
  const who={id:'reply-start'},running=turn=>({session:who,phase:{kind:'running',turn}});
  const stream=frame=>on['agent/assistant-stream']({agent:{session:who},frame});
  const reply=Array.from({length:300},(_,index)=>`ReplyLine${String(index).padStart(4,'0')}.`).join('');
  const send=(attemptId,text)=>{for(let at=0;at<text.length;at+=97)stream({type:'chunk',attemptId,chunk:{type:'text-delta',text:text.slice(at,at+97)}});};
  const finish=turn=>{on['session/event'](who,{type:'turn/end',data:{turn,reason:{kind:'completed'}}});return JSON.parse(readFileSync(file,'utf8')).progress;};
  try{
    await on['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:{},agent:running(1),signal:new AbortController().signal},async()=>true);
    stream({type:'start',attemptId:'r1',turn:1,step:2});send('r1',reply);
    await new Promise(resolve=>setTimeout(resolve,1100));
    const streaming=JSON.parse(readFileSync(file,'utf8')).progress.steps.at(-1).reply;
    assert.equal(streaming.length,1200);assert.ok(streaming.endsWith('ReplyLine0299.'),'A streaming reply follows its end');
    const done=finish(1),last=done.steps.at(-1);
    assert.ok(last.reply.startsWith('ReplyLine0000.'),'A finished long reply starts at its beginning');
    assert.ok(last.reply.endsWith('…'));assert.equal(last.reply.length,1200);assert.equal(done.reply,last.reply);
    // A retried attempt's start is dropped with its text, and a short reply is unchanged.
    await on['tools/execute']({name:'mcp__wincu__windows_computer_use_wait',arguments:{},agent:running(2),signal:new AbortController().signal},async()=>true);
    stream({type:'start',attemptId:'r2',turn:2,step:3});send('r2','ABANDONED_START '+reply);
    stream({type:'end',attemptId:'r2',outcome:{kind:'abandoned'}});
    stream({type:'start',attemptId:'r3',turn:2,step:3});send('r3','Short final reply.');
    const short=finish(2).steps.at(-1).reply;
    assert.equal(short,'Short final reply.','A short reply is shown whole, without an abandoned start');
  }finally{for(const stop of stops)stop?.();}
}

// Standalone summary providers & createActivityTracker (W1 / C-170, C-171, C-185).
{
  // 1. Unconfigured summary provider returns null and gracefully falls back to source mode.
  assert.equal(resolveSummaryProvider({ config: { summary: { mode: 'off' } } }), null);
  const unconfigured = createProgressSummarizer(null, {
    getSettings: () => ({ ...DEFAULT_SETTINGS, progressOverlayEnabled: true, progressOverlayMode: 'summary' }),
    request: null,
    now: () => 10_000,
  });
  const fallbackOwner = owner();
  unconfigured.update(fallbackOwner);
  assert.equal(fallbackOwner.progress.displayMode, 'source');
  assert.equal(fallbackOwner.progress.summaryStatus, 'unavailable');

  // 2. MCP Sampling summary provider.
  let samplingPayload = null;
  const samplingProvider = createSamplingSummaryProvider({
    sampleMessage: async (req) => {
      samplingPayload = req;
      return { content: { type: 'text', text: '正在通过 MCP sampling 总结进度。' } };
    },
  });
  const sampled = await samplingProvider(null, {}, 'test input', new AbortController().signal);
  assert.equal(sampled, '正在通过 MCP sampling 总结进度。');
  assert.equal(samplingPayload.maxTokens, SUMMARY_MAX_TOKENS);
  assert.equal(samplingPayload.messages[0].content.text, 'test input');

  // 3. OpenAI-compatible HTTP summary provider (loopback empty credential omits Authorization, priority over Sampling).
  const receivedHeaders = [];
  const mockLlm = createServer((req, res) => {
    receivedHeaders.push({ ...req.headers });
    let body = '';
    req.setEncoding('utf8').on('data', c => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: `Summary for ${parsed.model}` } }],
      }));
    });
  });
  mockLlm.listen(0, '127.0.0.1');
  await once(mockLlm, 'listening');
  try {
    const endpoint = `http://127.0.0.1:${mockLlm.address().port}/v1/chat/completions`;
    const httpProvider = createHttpSummaryProvider({
      endpoint,
      model: 'local-mini',
      apiKey: 'test-key',
    });
    const out = await httpProvider(null, {}, 'summary prompt', new AbortController().signal);
    assert.equal(out, 'Summary for local-mini');
    assert.equal(receivedHeaders.at(-1)['content-type'], 'application/json');
    assert.equal(receivedHeaders.at(-1).authorization, 'Bearer test-key');

    // Unified llm config: explicit HTTP provider beats Sampling, and empty loopback credential omits Authorization.
    let sampleHits = 0;
    const unified = resolveSummaryProvider({
      llm: { provider: 'openai-compatible', endpoint, model: 'unified-local', getCredential: () => '' },
      sampleMessage: async () => { sampleHits++; return { role: 'assistant', content: { type: 'text', text: 'nope' } }; },
    });
    assert.equal(await unified(null, {}, 'summary prompt', new AbortController().signal), 'Summary for unified-local');
    assert.equal(sampleHits, 0);
    assert.equal(Object.hasOwn(receivedHeaders.at(-1), 'authorization'), false);
  } finally {
    mockLlm.closeAllConnections?.();
    await new Promise(resolve => mockLlm.close(resolve));
  }

  // 4. Standalone activity tracker: concurrent browser scopes, decoupled desktop lease,
  //    conditional PLAN_REQUIRED (only with trusted turn), and MCP notifications/progress.
  const standaloneDir = await mkdtemp(path.join(os.tmpdir(), 'wcu-standalone-activity-'));
  const actFile = path.join(standaloneDir, 'activity.json');
  const notifications = [];
  let cfg = { taskListMode: 'plan', session: { requireInitialPlan: true }, overlay: { progressEnabled: true, progressMode: 'source' } };
  const tracker = createActivityTracker({
    activityFile: actFile,
    getConfig: () => cfg,
    getLocale: () => 'en',
    onProgressNotification: note => notifications.push(note),
  });
  try {
    // Without a trusted turn boundary, PLAN_REQUIRED must NOT block standalone desktop calls.
    const noTurnCall = tracker.onCallStart({
      tool: 'windows_computer_use_click',
      requestId: 'c1',
      scopeKey: 'desktop',
      progressToken: 'tok-1',
    });
    assert.equal(noTurnCall.allowed, true);
    tracker.onCallEnd({ callKey: noTurnCall.callKey, ok: true });

    // With an explicit trusted turn boundary and plan mode, desktop call without plan returns PLAN_REQUIRED.
    tracker.beginTurn({ sessionId: 's1', turn: 1, trusted: true });
    const blocked = tracker.onCallStart({
      sessionId: 's1',
      turn: 1,
      tool: 'windows_computer_use_click',
      requestId: 'c2',
      scopeKey: 'desktop',
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.error, PLAN_REQUIRED);

    // Submitting a plan lifts PLAN_REQUIRED for the turn.
    const planCall = tracker.onCallStart({
      sessionId: 's1',
      turn: 1,
      tool: 'windows_computer_use_click',
      requestId: 'c3',
      scopeKey: 'desktop',
      args: { plan: ['Open settings', 'Verify toggle', 'Report result'], task: 1 },
    });
    assert.equal(planCall.allowed, true);
    tracker.onCallEnd({ callKey: planCall.callKey, ok: true });

    // Concurrent browser sessions execute simultaneously without COMPUTER_USE_BUSY.
    const b1 = tracker.onCallStart({ sessionId: 's1', turn: 1, tool: 'windows_computer_use_screenshot', requestId: 'b1', scopeKey: 'browser:alpha', browserSession: 'alpha', progressToken: 'p-a' });
    const b2 = tracker.onCallStart({ sessionId: 's1', turn: 1, tool: 'windows_computer_use_screenshot', requestId: 'b2', scopeKey: 'browser:beta', browserSession: 'beta', progressToken: 'p-b' });
    assert.equal(b1.allowed, true);
    assert.equal(b2.allowed, true);
    assert.equal(tracker.getState().activeCallCount, 2);

    // Desktop lease is tracked independently.
    tracker.setDesktopLease({ active: true, holder: 'agent-1' });
    const snapshot = JSON.parse(readFileSync(actFile, 'utf8'));
    assert.equal(snapshot.desktopLease.holder, 'agent-1');
    assert.equal(snapshot.desktopLease.active, true);
    assert.equal(snapshot.activeScopes.length, 2);

    tracker.onCallEnd({ callKey: b1.callKey, ok: true });
    tracker.onCallEnd({ callKey: b2.callKey, ok: true });
    tracker.setDesktopLease({ active: false });
    tracker.endTurn({ sessionId: 's1', turn: 1 });
    assert.ok(notifications.some(n => n.progressToken === 'tok-1' && n.progress === 1));
  } finally {
    tracker.close();
  }
}

console.log(JSON.stringify({passed:true,defaultZeroModelCalls:true,optIn:true,boundedInput:true,rateLimitedAcrossSteps:true,stepChangeKeepsSummary:true,finalSummary:true,historyInput:true,
  noDuplicateRequest:true,singleInFlight:true,staleResponsesDiscarded:true,disableAndCloseCancel:true,timeoutFallback:true,
  failureNoRetryLoop:true,sessionIsolation:true,standaloneProviders:true,standaloneActivityTracker:true,paidApiCalls:0,root}));
