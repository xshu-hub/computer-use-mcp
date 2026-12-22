import {lstatSync,readFileSync,unwatchFile,watchFile} from 'node:fs';
import {ACTIVITY_IDLE_MS,DESKTOP_IDLE_MS,atomicJson} from './takeover.mjs';
import { hostToolName as shortName, isBrowserCall, isQuietCall, hasPlan, isDesktopTool, PLAN_REQUIRED, planRequiredResult } from './catalog.mjs';
export { hasPlan, isDesktopTool, PLAN_REQUIRED, planRequiredResult };
import {createProgressSummarizer,createScopedSampler} from './progress-summary.mjs';
import {BROWSER_TASK_STATES,browserTaskLabel,formatText,overlayLocale,overlayStrings,systemLocale} from './overlay-strings.mjs';

export { ACTIVITY_IDLE_MS };
// After a turn ends the overlay keeps its last state this long, so the user
// can read the result without raising the client window.
export const PROGRESS_LINGER_MS=20000;
export const ACTIVITY_FRAME_VERSION=1;
export const MAX_ACTIVITY_STEPS=8;
export const MAX_ACTIVITY_LABEL_CHARS=120;
export const MAX_ACTIVITY_DISPLAY_CHARS=512;
export const ACTIVITY_FRAME_STATUSES=Object.freeze(['running','waiting','done','failed','stopped']);
export const ACTIVITY_TERMINAL_STATUSES=Object.freeze(['done','failed','stopped']);
export const ACTIVITY_STEP_STATUSES=Object.freeze(['running','done','failed']);
const ACTIVITY_ID_RE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BROWSER_SESSION_RE=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_EXTERNAL_ACTIVITY_BYTES=256*1024;
const TERMINAL_STATUS_SET=new Set(ACTIVITY_TERMINAL_STATUSES);

// Only inspect leading codes. Details can contain URLs, IDs or page text.
function browserFailureState(...errors) {
  for (const error of errors) {
    if (typeof error !== 'string') continue;
    const code = /^(?:Error:\s*)?([A-Z][A-Z0-9_]{2,60})(?=:|\s|$)/.exec(error)?.[1];
    switch (code) {
      case 'BROWSER_SESSION_LIMIT_REACHED': return 'workspace_full';
      case 'BROWSER_TAB_LIMIT_REACHED': return 'tabs_full';
      case 'COMPUTER_USE_BUSY': case 'BROWSER_BUSY': case 'BROWSER_PROFILE_BUSY': return 'busy';
      case 'BROWSER_SESSION_MISMATCH': return 'workspace_mismatch';
      case 'BROWSER_TAB_NOT_FOUND': return 'tab_missing';
      case 'BROWSER_ELEMENT_STALE': case 'BROWSER_OBSERVATION_STALE':
      case 'BROWSER_DOCUMENT_CHANGED': case 'BROWSER_TARGET_CHANGED': return 'stale';
      case 'BROWSER_ELEMENT_COVERED': return 'covered';
    }
  }
  return 'error';
}

// Bounded history: the most recent steps, older steps keep only the tail of
// their text, the current step keeps more.
const MAX_STEPS=24,MAX_ACTIONS=6,OLD_STEP_TEXT=400,CURRENT_TEXT=1200,INTENT_TEXT=300;

const callArguments=value=>{
  if(typeof value==='string')try{return JSON.parse(value);}catch{return {};}
  return value&&typeof value==='object'?value:{};
};
const cleanText=text=>text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'');
// Keep UTF-16 limits while moving a cut away from a surrogate pair boundary.
const high=code=>code>=0xD800&&code<=0xDBFF;
const low=code=>code>=0xDC00&&code<=0xDFFF;
const headText=(text,limit)=>{
  let end=Math.min(text.length,limit);
  if(end<text.length&&high(text.charCodeAt(end-1))&&low(text.charCodeAt(end)))end--;
  return text.slice(0,end);
};
const lastText=(text,limit)=>{
  let start=Math.max(0,text.length-limit);
  if(start>0&&low(text.charCodeAt(start))&&high(text.charCodeAt(start-1)))start++;
  return text.slice(start);
};
const tail=(text,limit)=>text.length>limit?'…'+lastText(text,limit-1):text;

function activityError(code,message){
  return Object.assign(new Error(`${code}: ${message}`),{code});
}

export function normalizeActivityTurnId(raw){
  if(typeof raw==='number'){
    return Number.isSafeInteger(raw)&&raw>=1?String(raw):null;
  }
  if(typeof raw==='string'){
    const trimmed=raw.trim();
    if(!trimmed||!ACTIVITY_ID_RE.test(trimmed))return null;
    return trimmed;
  }
  return null;
}

export function isTrustedActivityTurn(context={}){
  if(!context||typeof context!=='object')return false;
  return context.trustedTurn===true&&normalizeActivityTurnId(context.turnId??context.turn)!==null;
}

export function normalizeActivityBrowserSession(raw){
  if(raw===undefined||raw===null||raw===''||raw==='default')return null;
  if(typeof raw!=='string'||!BROWSER_SESSION_RE.test(raw)){
    throw activityError('INVALID_ARGUMENTS','browserSession must be null or 1-64 ASCII chars.');
  }
  return raw;
}

function truncateCodePoints(text,limit){
  const chars=[...text];
  if(chars.length<=limit)return text;
  if(limit<=1)return chars.slice(0,Math.max(0,limit)).join('');
  return chars.slice(0,limit-1).join('')+'…';
}

export function sanitizeActivityText(raw,maxChars=MAX_ACTIVITY_DISPLAY_CHARS){
  if(typeof raw!=='string')return '';
  let text=raw.normalize('NFC').replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/gu,' ').trim();
  if(!text)return '';
  text=text
    .replace(/data:image\/[^\s,;]+;base64,[A-Za-z0-9+/=_-]+/gi,'[redacted]')
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"']+/gi, candidate => {
      try {
        const url = new URL(candidate);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.href;
      } catch {
        return '[redacted]';
      }
    })
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,'[redacted]')
    .replace(/\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie)\s*[:=]\s*\S+/gi,'[redacted]')
    .replace(/\bwcu-(?:ref|del)-[A-Za-z0-9_-]+/gi,'[redacted]')
    .replace(/\s+/gu,' ')
    .trim();
  return truncateCodePoints(text,maxChars);
}

export function sanitizeActivityLabel(raw){
  return sanitizeActivityText(raw,MAX_ACTIVITY_LABEL_CHARS);
}

function normalizeFrameStatus(raw,fallback='waiting'){
  const value=String(raw??'').trim().toLowerCase();
  if(value==='running'||value==='acting'||value==='thinking'||value==='replying')return 'running';
  if(value==='waiting')return 'waiting';
  if(value==='done'||value==='completed')return 'done';
  if(value==='failed'||value==='error')return 'failed';
  if(value==='stopped'||value==='aborted')return 'stopped';
  return fallback;
}

function normalizeStepStatus(raw){
  const value=String(raw??'').trim().toLowerCase();
  if(value==='done'||value==='completed'||value==='returned')return 'done';
  if(value==='failed'||value==='error')return 'failed';
  return 'running';
}

function extractSanitizedSteps(source){
  const rawSteps=[];
  if(Array.isArray(source?.steps)){
    for(const item of source.steps){
      if(!item||typeof item!=='object')continue;
      if(Array.isArray(item.actions)){
        for(const act of item.actions){
          if(!act||typeof act!=='object')continue;
          const label=sanitizeActivityLabel(act.label)||'action';
          rawSteps.push({label,status:normalizeStepStatus(act.status??act.state)});
        }
      }else if(typeof item.label==='string'){
        const label=sanitizeActivityLabel(item.label)||'action';
        rawSteps.push({label,status:normalizeStepStatus(item.status??item.state)});
      }
    }
  }
  return rawSteps.slice(-MAX_ACTIVITY_STEPS);
}

function resolveBrokerScopeContext(requestContext,source={}){
  if(!requestContext||typeof requestContext!=='object'){
    throw activityError('WCU_BROKER_SCOPE','Activity frame requires requestContext.');
  }
  const principal=typeof requestContext.principal==='string'?requestContext.principal.trim():'';
  const connectionId=typeof requestContext.connectionId==='string'?requestContext.connectionId.trim():'';
  if(!principal||/[\x00-\x1f\x7f]/.test(principal)||!ACTIVITY_ID_RE.test(connectionId)){
    throw activityError('WCU_BROKER_SCOPE','Invalid principal or connectionId in requestContext.');
  }
  const browserSession=normalizeActivityBrowserSession(requestContext.browserSession);
  const ctxTurnId=normalizeActivityTurnId(requestContext.turnId??requestContext.turn);
  const srcTurnId=normalizeActivityTurnId(source?.turnId??source?.turn);
  if(ctxTurnId&&srcTurnId&&ctxTurnId!==srcTurnId){
    throw activityError('WCU_BROKER_SCOPE','Activity frame turnId does not match requestContext.');
  }
  const turnId=ctxTurnId??srcTurnId;
  if(!turnId){
    throw activityError('WCU_BROKER_SCOPE','Activity frame requires a valid turnId.');
  }
  if(source?.principal!==undefined&&source.principal!==principal){
    throw activityError('WCU_BROKER_SCOPE','Activity frame principal does not match requestContext.');
  }
  if(source?.connectionId!==undefined&&source.connectionId!==connectionId){
    throw activityError('WCU_BROKER_SCOPE','Activity frame connectionId does not match requestContext.');
  }
  if(source?.browserSession!==undefined){
    const srcSession=normalizeActivityBrowserSession(source.browserSession);
    if(srcSession!==browserSession){
      throw activityError('WCU_BROKER_SCOPE','Activity frame browserSession does not match requestContext.');
    }
  }
  return {principal,connectionId,browserSession,turnId};
}

export function buildActivityFrame(source={},requestContext,{seq,now=Date.now,lingerMs=PROGRESS_LINGER_MS,mode,desktopLeaseActive}={}){
  const scope=resolveBrokerScopeContext(requestContext,source);
  const resolvedSeq=seq??source?.seq;
  if(!Number.isSafeInteger(resolvedSeq)||resolvedSeq<=0){
    throw activityError('INVALID_ARGUMENTS','Activity frame seq must be a positive integer.');
  }
  const nowMs=Math.trunc(typeof now==='function'?now():Number(now??Date.now()));
  const updatedAt=Number.isSafeInteger(source?.updatedAt)?source.updatedAt:nowMs;
  if(!Number.isSafeInteger(updatedAt)){
    throw activityError('INVALID_ARGUMENTS','Activity frame updatedAt must be a safe integer.');
  }
  const status=normalizeFrameStatus(source?.status??source?.progress?.status,'waiting');
  const steps=extractSanitizedSteps(source?.steps?source:source?.progress??{});

  let counts;
  if(source?.counts&&typeof source.counts==='object'){
    const {total,completed,failed}=source.counts;
    if(!Number.isSafeInteger(total)||total<0||!Number.isSafeInteger(completed)||completed<0||
      !Number.isSafeInteger(failed)||failed<0||completed+failed>total){
      throw activityError('INVALID_ARGUMENTS','Activity frame counts are invalid.');
    }
    counts={total,completed,failed};
  }else{
    const completed=steps.filter(s=>s.status==='done').length;
    const failed=steps.filter(s=>s.status==='failed').length;
    counts={total:steps.length,completed,failed};
  }

  let display;
  const rawDisplay=source?.display;
  if(rawDisplay&&typeof rawDisplay==='object'){
    const displayMode=rawDisplay.mode==='summary'?'summary':rawDisplay.mode==='source'?'source':null;
    const displayText=displayMode?sanitizeActivityText(rawDisplay.text,MAX_ACTIVITY_DISPLAY_CHARS):'';
    if(displayMode&&displayText){
      display={mode:displayMode,text:displayText};
    }
  }else if(mode==='summary'||mode==='source'){
    const candidate=mode==='summary'
      ? (source?.progress?.summary??source?.summary??'')
      : (source?.sourceText??steps.map(s=>s.label).join(' · '));
    const displayText=sanitizeActivityText(candidate,MAX_ACTIVITY_DISPLAY_CHARS);
    if(displayText)display={mode,text:displayText};
  }

  const isTerminal=TERMINAL_STATUS_SET.has(status);
  const terminalUntil=isTerminal
    ? (Number.isSafeInteger(source?.terminalUntil)?source.terminalUntil:(lingerMs>0?updatedAt+lingerMs:updatedAt))
    : null;

  return {
    frameVersion:ACTIVITY_FRAME_VERSION,
    ...(scope.browserSession && BROWSER_TASK_STATES.includes(source?.taskState)
      ? { taskState: source.taskState } : {}),
    connectionId:scope.connectionId,
    principal:scope.principal,
    browserSession:scope.browserSession,
    turnId:scope.turnId,
    seq:resolvedSeq,
    updatedAt,
    status,
    desktopLeaseActive:Boolean(desktopLeaseActive??source?.desktopLeaseActive??source?.desktopLease?.active??false),
    steps,
    ...(display?{display}:{}),
    counts,
    terminalUntil,
  };
}

export function readExternalActivityFrame(filePath,requestContext,{seq,now=Date.now,lingerMs=PROGRESS_LINGER_MS,mode}={}){
  if(typeof filePath!=='string'||!filePath.trim())return null;
  let info;
  try{
    info=lstatSync(filePath);
  }catch{
    return null;
  }
  if(!info.isFile()||info.size<=0||info.size>MAX_EXTERNAL_ACTIVITY_BYTES)return null;
  let parsed;
  try{
    parsed=JSON.parse(readFileSync(filePath,'utf8'));
  }catch{
    return null;
  }
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return null;
  const progress=parsed.progress&&typeof parsed.progress==='object'?parsed.progress:{};
  const steps=extractSanitizedSteps(progress);
  const status=parsed.active===false&&!progress.status
    ? 'done'
    : normalizeFrameStatus(progress.status??(parsed.active?'running':'waiting'),'waiting');
  const displayMode=mode??(progress.displayMode==='summary'?'summary':progress.displayMode==='source'?'source':undefined);
  const summaryText=displayMode==='summary'?sanitizeActivityText(progress.summary??'',MAX_ACTIVITY_DISPLAY_CHARS):'';
  const sourceText=displayMode==='source'?sanitizeActivityText(steps.map(s=>s.label).join(' · '),MAX_ACTIVITY_DISPLAY_CHARS):'';
  const displayText=displayMode==='summary'?summaryText:sourceText;
  const nowMs=Math.trunc(typeof now==='function'?now():Number(now??Date.now()));
  const terminalUntil=TERMINAL_STATUS_SET.has(status)
    ? (Number.isSafeInteger(parsed.lingerUntil)?parsed.lingerUntil:nowMs+lingerMs)
    : null;
  // Project strictly into THIS caller's scope (never trust foreign sessionId/turn in the external file).
  return buildActivityFrame(
    {
      seq,
      updatedAt:nowMs,
      status,
      desktopLeaseActive:Boolean(parsed.desktopLease?.active??parsed.indicator??false),
      steps,
      ...(displayMode&&displayText?{display:{mode:displayMode,text:displayText}}:{}),
      terminalUntil,
    },
    requestContext,
    {seq,now:()=>nowMs,lingerMs}
  );
}

function makeBrokerActivityContext(requestContext,scope){
  const nowMs=Date.now();
  const monoNow=performance.now();
  return {
    principal:scope.principal,
    connectionId:scope.connectionId,
    browserSession:scope.browserSession,
    requestId:requestContext.requestId??`activity-${nowMs}`,
    turnId:scope.turnId,
    trustedTurn:isTrustedActivityTurn({...requestContext,turnId:scope.turnId}),
    configRevision:Number.isSafeInteger(requestContext.configRevision)&&requestContext.configRevision>0?requestContext.configRevision:1,
    stopGeneration:Number.isSafeInteger(requestContext.stopGeneration)&&requestContext.stopGeneration>=0?requestContext.stopGeneration:0,
    deadlineMs:Number.isSafeInteger(requestContext.deadlineMs)?requestContext.deadlineMs:nowMs+5000,
    deadlineMonoMs:Number.isFinite(requestContext.deadlineMonoMs)?requestContext.deadlineMonoMs:monoNow+5000,
    signal:requestContext.signal??new AbortController().signal,
  };
}

export async function publishActivity(frame,requestContext,{adapter,publish,now=Date.now,lingerMs=PROGRESS_LINGER_MS,mode}={}){
  const sanitized=buildActivityFrame(frame,requestContext,{now,lingerMs,mode});
  const brokerCtx=makeBrokerActivityContext(requestContext,sanitized);
  const targetAdapter=adapter??requestContext?.adapter;
  if(targetAdapter&&typeof targetAdapter.request==='function'){
    const res=await targetAdapter.request('activity','publish',sanitized,brokerCtx);
    return {...res,frame:sanitized};
  }
  if(typeof publish==='function'){
    const res=await publish(sanitized,brokerCtx);
    return {...(res&&typeof res==='object'?res:{accepted:true,seq:sanitized.seq}),frame:sanitized};
  }
  return {accepted:true,seq:sanitized.seq,frame:sanitized};
}

export async function clearActivity(turnId,requestContext,{adapter,clear}={}){
  const normalizedTurn=normalizeActivityTurnId(turnId??requestContext?.turnId??requestContext?.turn);
  if(!normalizedTurn){
    throw activityError('INVALID_ARGUMENTS','clearActivity requires a valid turnId.');
  }
  const scope=resolveBrokerScopeContext({...requestContext,turnId:normalizedTurn},{turnId:normalizedTurn});
  const brokerCtx=makeBrokerActivityContext(requestContext,scope);
  const targetAdapter=adapter??requestContext?.adapter;
  if(targetAdapter&&typeof targetAdapter.request==='function'){
    return targetAdapter.request('activity','clear',{turnId:normalizedTurn},brokerCtx);
  }
  if(typeof clear==='function'){
    return clear({turnId:normalizedTurn},brokerCtx);
  }
  return {cleared:true};
}

// Plain-language names for what a call does, in the overlay's language. They
// come from the tool name and the shape of the call (page or window, which
// special element, how many batch steps) and never from values: no typed text,
// URLs, selectors or coordinates.
export function actionLabel(name,args={},locale='zh'){
  const tool=shortName(name),words=overlayStrings(locale);
  if(tool==='batch'){
    const steps=Array.isArray(args.steps)?args.steps:[];
    const kinds=[...new Set(steps.map(step=>actionLabel(step?.action,{...callArguments(step?.arguments),browserTab:args.browserTab},locale)).filter(Boolean))];
    const count=formatText(steps.length===1?words.batchOne:words.batch,steps.length);
    if(!kinds.length)return count;
    const listed=kinds.slice(0,2).join(words.listSeparator);
    return formatText(words.batchKinds,count,kinds.length>2?formatText(words.batchMore,listed):listed);
  }
  if(tool==='set_value'){
    const id=String(args.elementId??'');
    if(/(?:^|:)new-tab$/.test(id))return words.newTab;
    if(/:address$/.test(id))return words.openAddress;
    if(/:connect$/.test(id))return words.connectBrowser;
    return words.fillIn;
  }
  const label=words.labels[tool];
  if(!label)return '';
  return label.length>1&&!args.browserTab?label[1]:label[0];
}

// A client can abort a call with a plain object ({kind:'user'}). Some
// MCP clients pass that object on as the error, so the agent would read
// "Error: [object Object]". Say what happened instead.
export function readableAbort(exec,result){
  if(!result?.isError||!exec.signal?.aborted||result.error?.message!=='[object Object]')return result;
  const message=exec.signal.reason?.kind==='user'
    ?'COMPUTER_USE_STOPPED_BY_USER: Stopped with the client stop button. Do not retry in this turn. Wait for the user to continue.'
    :'COMPUTER_USE_CANCELLED: The client cancelled this call before completion.';
  return {...result,content:[{type:'text',text:'Error: '+message}],error:{...result.error,message}};
}

const newProgress=(startedAt=Date.now())=>({status:'waiting',step:0,tool:'',action:'',reasoning:'',reply:'',steps:[],startedAt});
// One entry per model step: the actions it took and the text the client showed for it.
function stepEntry(progress,step){
  let entry=progress.steps.at(-1);
  if(entry?.step===step)return entry;
  for(const old of progress.steps){old.reasoning=tail(old.reasoning,OLD_STEP_TEXT);old.reply=tail(old.reply,OLD_STEP_TEXT);}
  entry={step,actions:[],reasoning:'',reply:''};progress.steps.push(entry);
  if(progress.steps.length>MAX_STEPS)progress.steps.splice(0,progress.steps.length-MAX_STEPS);
  return entry;
}
function addAction(progress,label){
  const entry=stepEntry(progress,progress.step||1),action={label,state:'running'};
  entry.actions.push(action);if(entry.actions.length>MAX_ACTIONS)entry.actions.splice(0,entry.actions.length-MAX_ACTIONS);
  progress.action=label;return action;
}

// The host knows turn boundaries; the stdio worker only knows individual calls.
// Keep this lease outside the worker so tool-list reloads preserve the series.
// getLocale gives the client interface language; the overlay, its step names and
// its AI summary use it. An idle publisher writes nothing, so the caller
// asks for a write with refresh() when the language changes or before a
// preview opens; otherwise the preview kept the language of the last series.
// Stopping desktop control with Esc or a custom shortcut also ends the turn.
// As with the client's stop button, the
// agent is cancelled and its queued messages stay. The server records each
// such stop in stateFile (stoppedAt), so a stop between two calls, while the
// model is still thinking, ends the turn too.
const STOPPED_BY_USER=/COMPUTER_USE_STOPPED_BY_USER/;
const stoppedByUser=result=>STOPPED_BY_USER.test(result?.error?.message??'')||Array.isArray(result?.content)&&result.content.some(part=>typeof part?.text==='string'&&STOPPED_BY_USER.test(part.text));
export function installActivity(ctx,file,{idleMs=ACTIVITY_IDLE_MS,lingerMs=PROGRESS_LINGER_MS,getSettings=()=>({}),getLocale=systemLocale,summaryOptions={},requirePlan=false,stateFile,stateIntervalMs=150}={}){
  let owner,lingering,closed=false,needsPublish=true;
  const stopTurn=(target,agent)=>{
    const phase=agent?.phase;
    if(closed||!target||owner!==target||target.stopped||agent?.session?.id!==target.id||
      phase?.kind!=='running'||phase.turn!==target.turn||typeof agent.cancel!=='function')return;
    target.stopped=true;
    const warn=error=>{
      try{ctx.logger?.warn?.('computer-use-mcp: could not stop the turn: %s',error?.message??error);}catch{}
    };
    try{Promise.resolve(agent.cancel({kind:'user'},{keepInbox:true})).catch(warn);}catch(error){warn(error);}
  };
  const readStop=()=>{
    if(!stateFile)return null;
    try{
      const {stoppedAt,stopEventSeriesKey}=JSON.parse(readFileSync(stateFile,'utf8'));
      return Number.isFinite(stoppedAt)?{at:stoppedAt,key:stopEventSeriesKey}:null;
    }catch{return null;}
  };
  let seenStoppedAt=readStop()?.at??0;
  const consumeStop=target=>{
    const stop=readStop();
    if(!stop||stop.at<=seenStoppedAt)return;
    seenStoppedAt=stop.at;
    if(target&&target.key===stop.key&&stop.at>=target.startedAt)stopTurn(target,target.agent);
  };
  if(stateFile){
    const onState=()=>consumeStop(owner);
    watchFile(stateFile,{interval:stateIntervalMs,persistent:false},onState);
    ctx.effect(()=>()=>unwatchFile(stateFile,onState));
  }
  // The turn of each session whose plan has been given.
  const planned=new Map();
  let timer,wakeAt;
  const locale=()=>overlayLocale(getLocale());
  // A turn's text that arrived before its first computer-use call (usually the
  // model deciding to use the browser). Kept in memory only, per running turn,
  // and shown only if that turn starts using the computer.
  const early=new Map();
  // The start of each step's reply, in memory only. While a reply streams the
  // file keeps its last characters so the overlay follows the end; when the
  // turn finishes, a final reply longer than that is shown from its start.
  const replyStarts=new WeakMap();
  const summaries=createProgressSummarizer(ctx,{...summaryOptions,getSettings,getLocale:locale,onChange:()=>{if(!closed)publish();}});
  const expireIdle=()=>{if(owner&&owner.pending===0&&!owner.otherPending&&Date.now()-owner.lastActive>=idleMs)owner=undefined;};
  let lastPublishWarning=0;
  const schedule=()=>{
    const next=closed?Infinity:owner||needsPublish?Date.now()+1000:lingering?.until??Infinity;
    if(timer&&Number.isFinite(next)&&wakeAt<=next)return;
    clearTimeout(timer);timer=undefined;
    if(!Number.isFinite(next))return;
    wakeAt=next;
    timer=setTimeout(()=>{timer=undefined;publish();},Math.max(0,next-Date.now()));
    timer.unref();
  };
  const markDirty=()=>{needsPublish=true;schedule();};
  const publish=()=>{try{
    needsPublish=true;expireIdle();
    if(lingering&&(owner||Date.now()>=lingering.until))lingering=undefined;
    const shown=owner??lingering?.owner;
    summaries.update(shown);
    // Only the overlay reads this text. While it is off the text stays in
    // memory, so turning it on mid-turn still shows the whole turn.
    atomicJson(file,{active:!!owner,sessionId:owner?.id??null,turn:owner?.turn??null,indicator:!!owner?.desktop,expiresAt:owner?Date.now()+5000:0,locale:locale(),
      ...(shown&&getSettings().progressOverlayEnabled!==false?{progress:shown.progress}:{}),...(!owner&&lingering?{lingerUntil:lingering.until}:{})});
    needsPublish=false;
  }catch(error){
    needsPublish=true;
    // Display diagnostics must never turn an already completed action into a
    // failed tool result or prevent pending counters from being released.
    if (!closed && Date.now()-lastPublishWarning>10000) {lastPublishWarning=Date.now();try{ctx.logger.warn?.('Progress display unavailable: %s', error.message);}catch{}}
  }finally{schedule();}
  };
  publish();
  const startOwner=(session,turn)=>{
    const seed=early.get(session.id);early.delete(session.id);
    const progress=newProgress(seed?.turn===turn?seed.startedAt:Date.now());
    if(seed?.turn===turn&&seed.step){
      progress.step=seed.step;const entry=stepEntry(progress,seed.step);
      entry.reasoning=progress.reasoning=seed.reasoning;entry.reply=progress.reply=seed.reply;
      if(seed.reasoning){progress.intent=headText(seed.reasoning,INTENT_TEXT);progress.intentStep=seed.step;}
    }
    return progress;
  };
  ctx.on('tools/execute',async(exec,next)=>{
    const session=exec.agent?.session;
    const turn=exec.agent?.phase?.kind==='running'?exec.agent.phase.turn:undefined;
    if(!isDesktopTool(exec.name)){
      // Another tool inside a computer-use turn gets a line in the step
      // history when it has a plain-language name; nothing else changes.
      const label=owner&&session?.id===owner.id&&turn===owner.turn?actionLabel(exec.name,callArguments(exec.arguments),locale()):'';
      if(!label)return next();
      const current=owner,progress=current.progress,action=addAction(progress,label);
      current.otherPending=(current.otherPending??0)+1;
      progress.status='acting';markDirty();if(getSettings().progressOverlayEnabled!==false)publish();
      try{const result=await next();action.state=result?.isError?'error':'done';return result;}
      catch(error){action.state='error';throw error;}
      finally{current.otherPending=Math.max(0,(current.otherPending??1)-1);current.lastActive=Date.now();if(owner===current&&current.pending===0&&current.otherPending===0&&progress.action===label){progress.status='waiting';progress.action='';}if(owner===current&&getSettings().progressOverlayEnabled!==false)publish();markDirty();}
    }
    if(exec.signal?.aborted)return readableAbort(exec,await next());
    if(session&&turn!==undefined){
      if(typeof requirePlan==='function'?requirePlan():requirePlan){
        if(hasPlan(callArguments(exec.arguments)))planned.set(session.id,turn);
        else if(planned.get(session.id)!==turn)return planRequiredResult();
      }
      expireIdle();
      if(owner&&owner.id!==session.id)throw Error('COMPUTER_USE_BUSY: Another conversation is using the desktop. Wait for that operation series to finish or stop it before retrying.');
      if(!owner||owner.turn!==turn){
        // Consume any older event before publishing a new desktop owner.
        seenStoppedAt=Math.max(seenStoppedAt,readStop()?.at??0);
        owner={id:session.id,session,turn,key:JSON.stringify([session.id,turn]),agent:exec.agent,
          startedAt:Date.now(),pending:0,lastActive:Date.now(),desktop:false,progress:startOwner(session,turn)};
        lingering=undefined;
      }
      const current=owner;
      current.agent=exec.agent;
      // Browser-lane calls run in the background, and listing windows or waiting
      // touches nothing: they keep the series and its turn, but only a desktop
      // call turns on the screen indicator.
      const args=callArguments(exec.arguments),tool=shortName(exec.name);
      if(!isQuietCall(tool,args))current.desktop=true;
      const action=addAction(current.progress,actionLabel(tool,args,locale())||tool);
      current.pending++;current.progress.status='acting';current.progress.tool=tool;publish();
      try{
        const response=await next();
        // A client cancellation already stopped the caller. Only propagate
        // stop notifications that originated in the worker.
        const result=readableAbort(exec,response);
        if(response?.isError&&stoppedByUser(response)&&owner===current){
          stopTurn(current,exec.agent);
          const stop=readStop();
          if(stop?.key===current.key)seenStoppedAt=Math.max(seenStoppedAt,stop.at);
        }
        action.state=result?.isError?'error':'done';current.progress.lastAction={tool,status:result?.isError?'error':'returned'};return result;}
      catch(error){action.state='error';current.progress.lastAction={tool,status:'error'};throw error;}
      finally{current.pending--;current.lastActive=Date.now();if(owner===current&&current.pending===0&&!current.otherPending){current.progress.status='waiting';current.progress.tool='';current.progress.action='';}if(owner===current)publish();}
    }
    return readableAbort(exec,await next());
  },{global:true});
  ctx.on('session/event',(session,event)=>{
    const turn=event.data?.turn;
    if(event.type==='turn/end'){
      early.delete(session.id);
      if(planned.get(session.id)===turn)planned.delete(session.id);
      if(owner?.id===session.id&&owner.turn===turn){
        const kind=event.data.reason?.kind,progress=owner.progress;
        progress.status=kind==='aborted'?'stopped':kind==='error'?'failed':'done';
        progress.endedAt=Date.now();progress.tool='';progress.action='';
        const last=progress.steps.at(-1),start=last&&replyStarts.get(last);
        if(start&&start.length>CURRENT_TEXT){last.reply=headText(start.text,CURRENT_TEXT-1)+'…';if(progress.step===last.step)progress.reply=last.reply;}
        lingering=lingerMs>0?{owner,until:Date.now()+lingerMs}:undefined;owner=undefined;publish();
      }
      return;
    }
    const step=Number.isSafeInteger(event.data?.step)?event.data.step:undefined;
    if(event.type==='step/start')stepStarted(session.id,turn,step);
    // Older hosts recorded streamed text as assistant/chunk session events.
    const chunk=event.type==='assistant/chunk'?event.data.chunk:undefined;
    if(chunk)acceptText(session.id,turn,step,chunk);
  },{global:true});
  // The client streams the model's output as agent/assistant-stream frames: a start
  // frame names the turn and step of one model attempt, its chunk frames carry
  // the text, and an abandoned attempt is retried from the start.
  const attempts=new Map(),retried=new Set();
  ctx.on('agent/assistant-stream',({agent,frame}={})=>{
    const sessionId=agent?.session?.id;
    if(!sessionId||!frame)return;
    if(frame.type==='start'){
      if(!Number.isSafeInteger(frame.turn))return;
      const key=JSON.stringify([sessionId,frame.turn,frame.step]);
      attempts.set(frame.attemptId,{sessionId,turn:frame.turn,step:Number.isSafeInteger(frame.step)?frame.step:undefined,key});
      while(attempts.size>32)attempts.delete(attempts.keys().next().value);
      if(retried.delete(key))clearStepText(sessionId,frame.turn,frame.step);
      stepStarted(sessionId,frame.turn,frame.step);
      return;
    }
    const attempt=attempts.get(frame.attemptId);
    if(!attempt)return;
    if(frame.type==='end'){
      attempts.delete(frame.attemptId);
      if(frame.outcome?.kind==='abandoned'){retried.add(attempt.key);while(retried.size>32)retried.delete(retried.values().next().value);}
      return;
    }
    if(frame.type==='chunk')acceptText(sessionId,attempt.turn,attempt.step,frame.chunk);
  },{global:true});
  function stepStarted(sessionId,turn,step){
    if(turn===undefined)return;
    if(owner?.id===sessionId&&owner.turn===turn){
      const progress=owner.progress;
      if(step===undefined||step===progress.step&&progress.steps.at(-1)?.step===step)return;
      progress.step=step;stepEntry(progress,step);
      progress.reasoning='';progress.reply='';progress.status='waiting';markDirty();
      return;
    }
    const seed=early.get(sessionId);
    if(seed?.turn===turn&&seed.step===step)return;
    early.set(sessionId,{turn,step:step??0,reasoning:'',reply:'',startedAt:seed?.turn===turn?seed.startedAt:Date.now()});
    while(early.size>8)early.delete(early.keys().next().value);
  }
  function clearStepText(sessionId,turn,step){
    if(owner?.id===sessionId&&owner.turn===turn){
      const entry=owner.progress.steps.find(item=>item.step===step);
      if(entry){entry.reasoning='';entry.reply='';replyStarts.delete(entry);}
      if(owner.progress.step===step){owner.progress.reasoning='';owner.progress.reply='';}
      markDirty();
    } else {const seed=early.get(sessionId);if(seed?.turn===turn&&seed.step===step){seed.reasoning='';seed.reply='';}}
  }
  // Only text already emitted by the host is displayed; never synthesize
  // reasoning or copy tool arguments, user prompts or another session.
  function acceptText(sessionId,turn,step,chunk){
    const field=chunk?.type==='reasoning-delta'?'reasoning':chunk?.type==='text-delta'?'reply':null;
    const text=field&&typeof chunk.text==='string'?cleanText(chunk.text):'';
    if(!text||turn===undefined)return;
    if(!owner||owner.id!==sessionId||owner.turn!==turn){
      const seed=early.get(sessionId);
      if(seed?.turn===turn&&(step===undefined||seed.step===step))seed[field]=lastText(seed[field]+text,CURRENT_TEXT);
      return;
    }
    const progress=owner.progress;
    owner.lastActive=Date.now();
    // The turn's first reasoning usually restates the task; the summary needs it.
    if(field==='reasoning'){
      const at=step??progress.step;
      if(progress.intentStep===undefined)progress.intentStep=at;
      if(progress.intentStep===at&&(progress.intent??'').length<INTENT_TEXT)progress.intent=headText((progress.intent??'')+text,INTENT_TEXT);
    }
    if(step!==undefined&&step!==progress.step){progress.step=step;progress.reasoning='';progress.reply='';}
    const entry=stepEntry(progress,progress.step||1);
    const prev = progress[field];
    const next = lastText(prev + text, CURRENT_TEXT);
    progress[field] = next;
    entry[field] = entry[field] === prev ? next : lastText(entry[field] + text, CURRENT_TEXT);
    if(field==='reply'){
      const start=replyStarts.get(entry)??{text:'',length:0};
      if(start.text.length<CURRENT_TEXT)start.text=headText(start.text+text,CURRENT_TEXT);
      start.length+=text.length;replyStarts.set(entry,start);
    }
    progress.status=field==='reasoning'?'thinking':'replying';
    markDirty();
  }
  ctx.effect(()=>()=>{closed=true;summaries.close();owner=undefined;lingering=undefined;early.clear();publish();});
  return {refresh(){if(!closed)try{publish();}catch(error){ctx.logger.error(error);}}};
}

// Standalone activity tracker (W1 -> W5 / W2 / M2 F->A interface):
// - Consumes sanitized call/turn/text events from D1 and desktop lease updates from A.
// - Decouples ProgressFrame timeline (30s idle merge, 20s linger) from takeover indicator
//   (driven by desktop lease) and never disables standalone 30s stop cooldown.
// - Supports canonical string turnId migration (alongside legacy integer turns) and emits
//   sanitized ActivityFrame v1 payloads for A's Broker activity domain.
// - Allows concurrent browser/read scopes without COMPUTER_USE_BUSY.
// - Emits standard MCP notifications/progress when progressToken + notifyProgress exist.
export function createActivityTracker({
  activityFile,
  externalActivityFile = null,
  principal: defaultPrincipal = 'local-user:default',
  connectionId: defaultConnectionId = 'default',
  browserSession: defaultBrowserSession = null,
  adapter = null,
  onActivityFrame = null,
  getConfig = () => ({}),
  getSettings,
  getLlmConfig = null,
  getLocale = systemLocale,
  summaryOptions = {},
  idleMs = ACTIVITY_IDLE_MS,
  lingerMs = PROGRESS_LINGER_MS,
  now = Date.now,
  nowMono = () => performance.now(),
  fetchImpl = fetch,
  logger = null,
  onProgressNotification = null,
  enforceInitialPlan = true,
} = {}) {
  const resolveSettings = () => {
    if (typeof getSettings === 'function') return getSettings() ?? {};
    const cfg = typeof getConfig === 'function' ? (getConfig() ?? {}) : {};
    return {
      progressOverlayEnabled: cfg?.overlay?.progressEnabled ?? cfg?.progressOverlayEnabled ?? true,
      progressOverlayMode: cfg?.overlay?.progressMode ?? cfg?.progressOverlayMode ?? 'source',
      taskListMode: cfg?.taskListMode ?? 'auto',
      requireInitialPlan: cfg?.session?.requireInitialPlan ?? false,
      stopLatchUntilResume: cfg?.policy?.stopLatchUntilResume ?? false,
    };
  };
  const resolveLlmConfig = () => {
    if (typeof getLlmConfig === 'function') return getLlmConfig();
    const cfg = typeof getConfig === 'function' ? (getConfig() ?? {}) : {};
    return cfg?.llm ?? null;
  };

  let owner = undefined;
  let lingering = undefined;
  let closed = false;
  let needsPublish = true;
  let timer;
  let wakeAt;
  let lastPublishWarning = 0;
  let desktopLease = { active: false, holder: null, indicator: false };
  const activeCalls = new Map();
  const trustedTurns = new Map();
  const planned = new Set();
  const early = new Map();
  const slots = new Map();
  const replyStarts = new WeakMap();

  const locale = () => overlayLocale(getLocale());
  const findActiveSamplerForOwner = (shownOwner) => {
    if (shownOwner?.activityScope === false) return null;
    if (!shownOwner) return null;
    let matched = null;
    for (const rec of activeCalls.values()) {
      if (!rec.sampler) continue;
      if (rec.connectionId !== shownOwner.id) continue;
      if (rec.slot?.turnId !== shownOwner.turnId) continue;
      if (shownOwner.activityScope && typeof shownOwner.activityScope === 'string' && rec.slot?.key !== shownOwner.activityScope) {
        continue;
      }
      const expectedScope = {
        principal: rec.slot?.principal,
        connectionId: rec.connectionId,
        browserSession: rec.browserSession,
        requestId: rec.requestId,
      };
      if (rec.sampler.isAlive(expectedScope)) {
        matched = rec.sampler;
      }
    }
    return matched;
  };
  const hasExplicitSummaryRequest = Object.hasOwn(summaryOptions, 'request');
  const summaries = createProgressSummarizer(
    { logger },
    {
      getSettings: resolveSettings,
      getLocale: locale,
      now,
      nowMono,
      fetchImpl,
      ...(!hasExplicitSummaryRequest ? { getLlmConfig: resolveLlmConfig, getSampler: findActiveSamplerForOwner } : {}),
      ...summaryOptions,
      onChange: (updatedOwner) => {
        if (closed) return;
        publish();
        const slot = slots.get(updatedOwner?.activityScope);
        if (slot?.activeCount) emitSlotFrame(slot);
      },
    }
  );

  let frameSeq = 0;
  const pendingFrames = new Set();
  const slotKeyOf = (sid, turnId, principal, browserSession) => JSON.stringify([sid, turnId, principal, browserSession]);
  const planKeyOf = (sid, turnId) => `${sid}\0${turnId}`;
  const legacyTurnValue = (turnId, raw) => {
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1) return raw;
    if (typeof turnId === 'string' && /^[1-9]\d*$/.test(turnId)) return Number(turnId);
    return turnId;
  };
  const resolveBrowserSessionSafe = (raw) => {
    try {
      return normalizeActivityBrowserSession(raw);
    } catch {
      return null;
    }
  };

  const ensureSlot = ({
    sid,
    turnId,
    principal = defaultPrincipal,
    browserSession = defaultBrowserSession,
    trusted = false,
  }) => {
    const ownerPrincipal = typeof principal === 'string' && principal.trim() ? principal.trim() : defaultPrincipal;
    const workspace = resolveBrowserSessionSafe(browserSession);
    const key = slotKeyOf(sid, turnId, ownerPrincipal, workspace);
    let slot = slots.get(key);
    if (!slot) {
      slot = {
        key,
        connectionId: sid,
        principal: ownerPrincipal,
        browserSession: workspace,
        turnId,
        trustedTurn: Boolean(trusted),
        seq: 0,
        status: 'waiting',
        terminal: false,
        terminalUntil: null,
        total: 0,
        completed: 0,
        failed: 0,
        steps: [],
        activeCount: 0,
        startedAt: now(),
        lastActive: now(),
      };
      slots.set(key, slot);
      while (slots.size > 64) slots.delete(slots.keys().next().value);
    } else if (trusted) {
      slot.trustedTurn = true;
    }
    return slot;
  };

  const trackBrowserTask = (current, slot) => {
    slot.browserTask = true;
    current.browserTasks.set(slot.key, slot);
    if (current.browserTasks.size > 32) current.browserTasks.delete(current.browserTasks.keys().next().value);
  };
  const taskState = (slot, time) => {
    if (slot.released) return 'closed';
    if (slot.blocked) return 'blocked';
    if (slot.activeCount) return slot.waitingCount === slot.activeCount ? 'resource_wait' : 'running';
    return slot.failure ?? (time - slot.lastActive < 2500 ? 'recent' : 'idle');
  };

  const buildSlotFrame = (slot, { advanceSeq = false, requestContext = null, modeOverride } = {}) => {
    const settings = resolveSettings();
    const seq = advanceSeq ? (slot.seq = ++frameSeq) : Math.max(1, slot.seq);
    const shownOwner = owner?.activityScope === slot.key
      ? owner
      : lingering?.owner?.activityScope === slot.key
        ? lingering.owner
        : null;
    const wantSummary = modeOverride === 'summary' || (modeOverride === undefined && settings.progressOverlayMode === 'summary');
    const rawSummary = wantSummary && shownOwner?.progress?.displayMode !== 'source'
      ? shownOwner?.progress?.summary ?? ''
      : '';
    const summaryText = sanitizeActivityText(rawSummary, MAX_ACTIVITY_DISPLAY_CHARS);
    const sourceText = sanitizeActivityText(slot.steps.map(s => s.label).join(' · '), MAX_ACTIVITY_DISPLAY_CHARS);
    const displayMode = modeOverride === 'source'
      ? 'source'
      : (wantSummary && summaryText ? 'summary' : 'source');
    const displayText = displayMode === 'summary' ? summaryText : sourceText;
    const ctx = requestContext ? {
      ...requestContext,
      principal: slot.principal,
      connectionId: slot.connectionId,
      browserSession: slot.browserSession,
      turnId: slot.turnId,
      trustedTurn: requestContext.trustedTurn ?? slot.trustedTurn,
    } : {
      principal: slot.principal,
      connectionId: slot.connectionId,
      browserSession: slot.browserSession,
      turnId: slot.turnId,
      trustedTurn: slot.trustedTurn,
    };
    return buildActivityFrame(
      {
        seq,
        updatedAt: Math.trunc(now()),
        status: slot.status,
        ...(slot.browserTask && { taskState: taskState(slot, now()) }),
        desktopLeaseActive: Boolean(desktopLease.active),
        steps: slot.steps.slice(-MAX_ACTIVITY_STEPS),
        counts: { total: slot.total, completed: slot.completed, failed: slot.failed },
        ...(settings.progressOverlayEnabled !== false && displayText
          ? { display: { mode: displayMode, text: displayText } }
          : {}),
        terminalUntil: slot.terminal ? (slot.terminalUntil ?? Math.trunc(now()) + lingerMs) : null,
      },
      ctx,
      { seq, now, lingerMs }
    );
  };

  const emitSlotFrame = (slot, requestContext = null, { forceTerminal = false } = {}) => {
    if (closed || !slot) return null;
    if (slot.terminal && !forceTerminal) return null;
    if (!adapter && typeof onActivityFrame !== 'function') return null;
    let frame;
    try {
      frame = buildSlotFrame(slot, { advanceSeq: true, requestContext });
    } catch (error) {
      try { logger?.warn?.('Activity frame build skipped: %s', error?.message ?? error); } catch {}
      return null;
    }
    if (typeof onActivityFrame === 'function') {
      try { onActivityFrame(frame); } catch {}
    }
    if (adapter && typeof adapter.request === 'function') {
      const ctx = {
        ...requestContext,
        principal: slot.principal,
        connectionId: slot.connectionId,
        browserSession: slot.browserSession,
        turnId: slot.turnId,
        trustedTurn: slot.trustedTurn,
      };
      const task = publishActivity(frame, ctx, { adapter, now, lingerMs }).catch((error) => {
        if (!closed && now() - lastPublishWarning > 10000) {
          lastPublishWarning = now();
          try { logger?.warn?.('Broker activity publish unavailable: %s', error?.message ?? error); } catch {}
        }
      }).finally(() => pendingFrames.delete(task));
      pendingFrames.add(task);
    }
    return frame;
  };

  const expireIdle = () => {
    if (owner && activeCalls.size === 0 && now() - owner.lastActive >= idleMs) {
      owner = undefined;
    }
  };

  const schedule = () => {
    const next = closed ? Infinity : (owner || needsPublish) ? now() + 1000 : (lingering?.until ?? Infinity);
    if (timer && Number.isFinite(next) && wakeAt <= next) return;
    clearTimeout(timer);
    timer = undefined;
    if (!Number.isFinite(next)) return;
    wakeAt = next;
    timer = setTimeout(() => { timer = undefined; publish(); }, Math.max(0, next - now()));
    timer.unref?.();
  };

  // Local presentation only. Never mix connections or project other workspace
  // names into broker frames. Do not persist page content, titles or URLs.
  const localProgress = current => {
    const progress = current.progress;
    if (current.explicitStep || progress.displayMode === 'summary') return progress;
    const tasks = [];
    for (const slot of current.browserTasks.values()) {
      const running = [...activeCalls.values()].findLast(call => call.slot === slot);
      const state = taskState(slot, now());
      tasks.push({ name: slot.browserSession, state, label: running?.label ?? slot.steps.at(-1)?.label ?? '' });
    }
    const idle = !current.trustedTurn && !activeCalls.size && now() - current.lastActive >= 2500;
    return { ...progress, idle, implicit: !current.trustedTurn, tasks };
  };

  const snapshot = () => {
    expireIdle();
    if (lingering && (owner || now() >= lingering.until)) lingering = undefined;
    const shown = owner ?? lingering?.owner;
    const settings = resolveSettings();
    const desktopIdle = shown?.desktop && !shown.trustedTurn && !activeCalls.size && !desktopLease.active &&
      !shown.browserTasks.size && now() - shown.lastActive >= DESKTOP_IDLE_MS;
    const indicatorOn = !desktopIdle && Boolean(desktopLease.indicator || desktopLease.active || owner?.desktop);
    return {
      active: !desktopIdle && Boolean(owner || desktopLease.active),
      sessionId: owner?.id ?? null,
      turn: owner?.turn ?? null,
      turnId: owner?.turnId ?? null,
      trustedTurn: Boolean(owner?.trustedTurn),
      standaloneCooldown: !settings.stopLatchUntilResume,
      indicator: indicatorOn,
      desktopLease: { ...desktopLease },
      activeCallCount: activeCalls.size,
      activeScopes: [...new Set([...activeCalls.values()].map(c => c.scopeKey))],
      expiresAt: (owner || desktopLease.active) ? now() + 5000 : 0,
      locale: locale(),
      ...(shown && !desktopIdle && settings.progressOverlayEnabled !== false ? { progress: localProgress(shown) } : {}),
      ...(!owner && lingering ? { lingerUntil: lingering.until } : {}),
    };
  };

  const publish = () => {
    try {
      needsPublish = true;
      expireIdle();
      if (lingering && (owner || now() >= lingering.until)) lingering = undefined;
      const shown = owner ?? lingering?.owner;
      summaries.update(shown);
      // Renew running broker frames during long native waits, without adding steps.
      if (adapter) {
        for (const call of activeCalls.values()) {
          const slot = call.slot;
          if (slot?.activeCount && now() - (slot.renewedAt ?? slot.lastActive) >= 10000) {
            slot.renewedAt = now();
            emitSlotFrame(slot, call.requestContext);
          }
        }
      }
      // Never write to externalActivityFile; only write when an owned activityFile is configured.
      if (activityFile && activityFile !== externalActivityFile) {
        const data = snapshot();
        atomicJson(activityFile, data);
      }
      needsPublish = false;
    } catch (error) {
      needsPublish = true;
      if (!closed && now() - lastPublishWarning > 10000) {
        lastPublishWarning = now();
        try { logger?.warn?.('Progress display unavailable: %s', error?.message ?? error); } catch {}
      }
    } finally {
      schedule();
    }
  };

  if (activityFile && activityFile !== externalActivityFile) publish();

  const ensureOwner = (sessionId, turnId, rawTurn, trusted = false) => {
    const sid = String(sessionId || defaultConnectionId || 'default');
    const resolvedTurnId = normalizeActivityTurnId(turnId ?? rawTurn) ?? trustedTurns.get(sid)?.turnId ?? '1';
    const turnVal = legacyTurnValue(resolvedTurnId, rawTurn);
    const isTrusted = Boolean(trusted || (trustedTurns.get(sid)?.trusted === true && trustedTurns.get(sid)?.turnId === resolvedTurnId));
    if (!owner || owner.id !== sid || owner.turnId !== resolvedTurnId) {
      const seed = early.get(sid);
      early.delete(sid);
      const seedMatches = seed && normalizeActivityTurnId(seed.turnId ?? seed.turn) === resolvedTurnId;
      const progress = newProgress(seedMatches ? seed.startedAt : now());
      if (seedMatches && seed.step) {
        progress.step = seed.step;
        const entry = stepEntry(progress, seed.step);
        entry.reasoning = progress.reasoning = seed.reasoning;
        entry.reply = progress.reply = seed.reply;
        if (seed.reasoning) {
          progress.intent = headText(seed.reasoning, INTENT_TEXT);
          progress.intentStep = seed.step;
        }
      }
      owner = {
        id: sid,
        session: { id: sid },
        turn: turnVal,
        turnId: resolvedTurnId,
        trustedTurn: isTrusted,
        explicitStep: Boolean(seedMatches && seed.explicitStep),
        callCount: 0,
        browserTasks: new Map(),
        startedAt: now(),
        lastActive: now(),
        desktop: false,
        progress,
      };
      lingering = undefined;
    } else if (isTrusted) {
      owner.trustedTurn = true;
    }
    return owner;
  };

  const emitProgress = async (notifyProgress, progressToken, payload) => {
    if (progressToken === undefined || progressToken === null) return;
    const fn = typeof notifyProgress === 'function' ? notifyProgress : onProgressNotification;
    if (typeof fn !== 'function') return;
    try {
      await fn({ progressToken, ...payload });
    } catch {}
  };

  return {
    beginTurn({
      connectionId = defaultConnectionId,
      sessionId,
      principal = defaultPrincipal,
      browserSession = defaultBrowserSession,
      turn,
      turnId,
      trusted,
      trustedTurn,
      requestContext = null,
    } = {}) {
      const sid = String(sessionId || connectionId || 'default');
      const rawTurn = turnId ?? turn ?? 1;
      const resolvedTurnId = normalizeActivityTurnId(rawTurn) ?? '1';
      const turnVal = legacyTurnValue(resolvedTurnId, rawTurn);
      const isTrusted = Boolean(trusted ?? trustedTurn ?? true);
      trustedTurns.set(sid, { turn: turnVal, turnId: resolvedTurnId, trusted: isTrusted, startedAt: now() });
      ensureOwner(sid, resolvedTurnId, rawTurn, isTrusted);
      const slot = ensureSlot({ sid, turnId: resolvedTurnId, principal, browserSession, trusted: isTrusted });
      slot.status = 'waiting';
      slot.lastActive = now();
      publish();
      emitSlotFrame(slot, requestContext);
      return { sessionId: sid, turn: turnVal, turnId: resolvedTurnId, trusted: isTrusted };
    },

    endTurn({
      connectionId = defaultConnectionId,
      sessionId,
      principal = defaultPrincipal,
      browserSession = defaultBrowserSession,
      turn,
      turnId,
      reason = { kind: 'completed' },
      requestContext = null,
    } = {}) {
      const sid = String(sessionId || connectionId || 'default');
      early.delete(sid);
      const activeTrusted = trustedTurns.get(sid);
      const resolvedTurnId = normalizeActivityTurnId(turnId ?? turn) ?? activeTrusted?.turnId ?? (owner?.id === sid ? owner.turnId : null);
      if (resolvedTurnId) {
        planned.delete(planKeyOf(sid, resolvedTurnId));
      }
      if (activeTrusted && (!resolvedTurnId || activeTrusted.turnId === resolvedTurnId)) {
        trustedTurns.delete(sid);
      }
      const kind = typeof reason === 'string' ? reason : reason?.kind;
      const finalStatus = kind === 'aborted' || kind === 'stopped' ? 'stopped' : kind === 'error' || kind === 'failed' ? 'failed' : 'done';
      if (resolvedTurnId) {
        for (const rec of activeCalls.values()) {
          if (rec.connectionId === sid && rec.slot?.turnId === resolvedTurnId) {
            rec.sampler?.end();
          }
        }
        for (const slot of slots.values()) {
          if (slot.connectionId !== sid || slot.turnId !== resolvedTurnId || slot.terminal) continue;
          slot.status = finalStatus;
          slot.terminal = true;
          slot.terminalUntil = lingerMs > 0 ? Math.trunc(now()) + lingerMs : Math.trunc(now());
          slot.lastActive = now();
          emitSlotFrame(slot, requestContext, { forceTerminal: true });
        }
      }
      if (owner && owner.id === sid && (!resolvedTurnId || owner.turnId === resolvedTurnId)) {
        const progress = owner.progress;
        progress.status = finalStatus;
        progress.endedAt = now();
        progress.tool = '';
        progress.action = '';
        const last = progress.steps.at(-1);
        const start = last && replyStarts.get(last);
        if (start && start.length > CURRENT_TEXT) {
          last.reply = headText(start.text, CURRENT_TEXT - 1) + '…';
          if (progress.step === last.step) progress.reply = last.reply;
        }
        lingering = lingerMs > 0 ? { owner, until: now() + lingerMs } : undefined;
        owner = undefined;
        publish();
      }
    },

    clearPlannedTurn({ connectionId = defaultConnectionId, sessionId, turn, turnId } = {}) {
      const sid = String(sessionId || connectionId || 'default');
      const resolvedTurnId = normalizeActivityTurnId(turnId ?? turn);
      if (resolvedTurnId) {
        planned.delete(planKeyOf(sid, resolvedTurnId));
      } else {
        for (const key of [...planned]) {
          if (key.startsWith(`${sid}\0`)) planned.delete(key);
        }
      }
    },

    setDesktopLease({ active = false, holder = null, indicator } = {}) {
      desktopLease = {
        active: Boolean(active),
        holder: holder ?? null,
        indicator: indicator === undefined ? Boolean(active) : Boolean(indicator),
      };
      publish();
    },

    onCallStart({
      connectionId = defaultConnectionId,
      sessionId,
      principal = defaultPrincipal,
      turn,
      turnId,
      requestId = `${now()}-${activeCalls.size}`,
      scopeKey,
      browserSession = defaultBrowserSession,
      tool = '',
      args = {},
      progressToken,
      notifyProgress,
      trustedTurn,
      requestContext = null,
    } = {}) {
      const sid = String(sessionId || connectionId || 'default');
      const parsedArgs = callArguments(args);
      const short = shortName(tool);
      const settings = resolveSettings();
      const rawTurn = turnId ?? turn;
      const explicitTurnId = normalizeActivityTurnId(rawTurn);
      const activeTrusted = trustedTurns.get(sid);
      const effectiveTurnId = explicitTurnId ?? activeTrusted?.turnId ?? (owner?.id === sid ? owner.turnId : null) ?? 'unscoped';
      const trusted = trustedTurn !== undefined
        ? Boolean(trustedTurn === true && (explicitTurnId !== null || activeTrusted?.trusted === true))
        : Boolean(activeTrusted?.trusted === true && activeTrusted.turnId === effectiveTurnId);

      // Only enforce PLAN_REQUIRED when taskListMode === 'plan', requireInitialPlan === true,
      // and the call belongs to a trusted turn (trustedTurn === true && turnId !== null).
      const pKey = planKeyOf(sid, effectiveTurnId);
      if (
        enforceInitialPlan && isDesktopTool(tool) &&
        settings.taskListMode === 'plan' &&
        settings.requireInitialPlan === true &&
        trusted
      ) {
        if (hasPlan(parsedArgs)) {
          planned.add(pKey);
        } else if (!planned.has(pKey)) {
          return { allowed: false, error: PLAN_REQUIRED, result: planRequiredResult() };
        }
      }

      const current = ensureOwner(sid, effectiveTurnId, rawTurn, trusted);
      const slot = ensureSlot({ sid, turnId: effectiveTurnId, principal, browserSession, trusted });
      current.activityScope ??= slot.key;
      if (current.activityScope !== slot.key) current.activityScope = false;
      const label = sanitizeActivityLabel(actionLabel(short, parsedArgs, locale()) || short || 'action') || 'action';
      // Standalone stdio clients typically send calls without model step events.
      // Count starts across all workspaces in the turn, never completions.
      current.callCount++;
      if (!current.explicitStep) current.progress.step = current.callCount;
      const action = addAction(current.progress, label);
      const callKey = `${sid}:${String(requestId)}`;
      const normalizedBs = resolveBrowserSessionSafe(browserSession);
      if (normalizedBs && !['health', 'list_windows'].includes(short)) {
        slot.released = false;
        trackBrowserTask(current, slot);
      }
      const resolvedScope = scopeKey || (normalizedBs ? `browser:${normalizedBs}` : (isQuietCall(short, parsedArgs) ? 'quiet' : 'desktop'));
      if (isDesktopTool(tool) && !isBrowserCall(parsedArgs) && !normalizedBs &&
          (!isQuietCall(short, parsedArgs) || ['click','double_click','invoke','set_value','type_text'].includes(short))) {
        current.desktop = true;
      }
      const stepRecord = { label, status: 'running' };
      slot.steps.push(stepRecord);
      if (slot.steps.length > MAX_ACTIVITY_STEPS) slot.steps.splice(0, slot.steps.length - MAX_ACTIVITY_STEPS);
      slot.total += 1;
      slot.activeCount += 1;
      slot.status = 'running';
      slot.lastActive = now();

      const sampler = requestContext && typeof requestContext.sampleMessage === 'function'
        ? createScopedSampler(
            {
              ...requestContext,
              principal: slot.principal,
              connectionId: sid,
              browserSession: normalizedBs,
              requestId: requestContext.requestId ?? requestId,
            },
            { nowMono }
          )
        : null;

      const rec = {
        callKey,
        connectionId: sid,
        requestId: requestContext?.requestId ?? requestId,
        scopeKey: resolvedScope,
        browserSession: normalizedBs,
        tool: short,
        label,
        action,
        stepRecord,
        slot,
        owner: current,
        requestContext,
        sampler,
        startedAt: now(),
        progressToken,
        notifyProgress,
        waits: 0,
      };
      activeCalls.set(callKey, rec);
      current.lastActive = now();
      current.progress.status = 'acting';
      current.progress.tool = short;
      publish();
      const frame = emitSlotFrame(slot, requestContext);
      void emitProgress(notifyProgress, progressToken, { progress: 0, total: 1, message: label });
      const onBrowserResourceWait = () => {
        if (closed || slot.released || activeCalls.get(callKey) !== rec) return;
        if (++rec.waits === 1) {
          trackBrowserTask(current, slot);
          slot.waitingCount = (slot.waitingCount ?? 0) + 1;
          publish();
          emitSlotFrame(slot, requestContext);
        }
        let ended = false;
        return () => {
          if (ended || closed || activeCalls.get(callKey) !== rec) return;
          ended = true;
          if (--rec.waits === 0) {
            slot.waitingCount--;
            publish();
            emitSlotFrame(slot, requestContext);
          }
        };
      };
      return { allowed: true, callKey, label, turnId: effectiveTurnId, ...(frame ? { frame } : {}),
        ...(normalizedBs && { onBrowserResourceWait }) };
    },

    takeUnusedSampler(callKey) {
      const call = activeCalls.get(callKey);
      const sampler = call?.sampler;
      if (!sampler?.isAlive() || sampler.used) return null;
      call.sampler = null;
      return sampler;
    },

    onCallEnd({ connectionId = defaultConnectionId, sessionId, requestId, callKey, ok = true,
      errorCode, batchError, browserLaneError, progressToken, notifyProgress, requestContext = null } = {}) {
      const sid = String(sessionId || connectionId || 'default');
      const key = callKey || `${sid}:${String(requestId)}`;
      const rec = activeCalls.get(key);
      if (!rec) return;
      rec.sampler?.end();
      activeCalls.delete(key);
      const laneFailed = rec.tool === 'list_windows' && typeof browserLaneError === 'string' && !!browserLaneError;
      const failure = ok && !laneFailed ? undefined : browserFailureState(errorCode, batchError, browserLaneError);
      const detail = failure && browserTaskLabel(failure, locale());
      if (detail) {
        // Unnamed tabs and explicit model steps use step labels instead of task rows.
        rec.action.label = rec.stepRecord.label = sanitizeActivityLabel(`${detail} · ${rec.label}`);
      }
      rec.action.state = ok ? 'done' : 'error';
      if (rec.stepRecord) rec.stepRecord.status = ok ? 'done' : 'failed';
      if (rec.slot) {
        rec.slot.activeCount = Math.max(0, rec.slot.activeCount - 1);
        if (rec.waits) rec.slot.waitingCount--;
        if (ok) rec.slot.completed += 1;
        else rec.slot.failed += 1;
        rec.slot.lastActive = now();
        const ctx = requestContext ?? rec.requestContext;
        if (ctx?.browserObservation) rec.slot.blocked = ctx.browserObservation.blocked;
        if (ctx?.workspaceClosed && ok) rec.slot.released = true;
        if (laneFailed && rec.browserSession && !rec.slot.released) {
          trackBrowserTask(rec.owner, rec.slot);
        }
        rec.slot.failure = failure;
        if (!rec.slot.terminal) {
          rec.slot.status = rec.slot.activeCount > 0 ? 'running' : 'waiting';
        }
      }
      rec.owner.lastActive = now();
      rec.owner.progress.lastAction = { tool: rec.tool, status: ok ? 'returned' : 'error' };
      if (owner === rec.owner) {
        const running = [...activeCalls.values()].findLast(call => call.owner === owner);
        owner.progress.status = running ? 'acting' : 'waiting';
        owner.progress.tool = running?.tool ?? '';
        owner.progress.action = running?.label ?? '';
      }
      publish();
      emitSlotFrame(rec.slot, requestContext ?? rec.requestContext);
      void emitProgress(notifyProgress ?? rec.notifyProgress, progressToken ?? rec.progressToken, {
        progress: 1,
        total: 1,
        message: rec.label,
      });
    },

    onAssistantText({ sessionId = defaultConnectionId, connectionId, turn = 1, turnId, step, kind = 'reply', text = '' } = {}) {
      const sid = String(sessionId || connectionId || 'default');
      const resolvedTurnId = normalizeActivityTurnId(turnId ?? turn) ?? '1';
      const field = kind === 'reasoning' || kind === 'reasoning-delta' ? 'reasoning' : 'reply';
      const cleaned = typeof text === 'string' ? cleanText(text) : '';
      if (!cleaned) return;
      if (!owner || owner.id !== sid || owner.turnId !== resolvedTurnId) {
        const seed = early.get(sid) ?? { turn: legacyTurnValue(resolvedTurnId, turnId ?? turn), turnId: resolvedTurnId, step: step ?? 1, reasoning: '', reply: '', startedAt: now() };
        if (normalizeActivityTurnId(seed.turnId ?? seed.turn) === resolvedTurnId) {
          if (step !== undefined) {
            seed.explicitStep = true;
            seed.step = step;
          }
          seed[field] = lastText(seed[field] + cleaned, CURRENT_TEXT);
          early.set(sid, seed);
        }
        return;
      }
      const progress = owner.progress;
      if (step !== undefined) owner.explicitStep = true;
      owner.lastActive = now();
      if (field === 'reasoning') {
        const at = step ?? progress.step;
        if (progress.intentStep === undefined) progress.intentStep = at;
        if (progress.intentStep === at && (progress.intent ?? '').length < INTENT_TEXT) {
          progress.intent = headText((progress.intent ?? '') + cleaned, INTENT_TEXT);
        }
      }
      if (step !== undefined && step !== progress.step) {
        progress.step = step;
        progress.reasoning = '';
        progress.reply = '';
      }
      const entry = stepEntry(progress, progress.step || 1);
      const prev = progress[field];
      const next = lastText(prev + cleaned, CURRENT_TEXT);
      progress[field] = next;
      entry[field] = entry[field] === prev ? next : lastText(entry[field] + cleaned, CURRENT_TEXT);
      if (field === 'reply') {
        const start = replyStarts.get(entry) ?? { text: '', length: 0 };
        if (start.text.length < CURRENT_TEXT) start.text = headText(start.text + cleaned, CURRENT_TEXT);
        start.length += cleaned.length;
        replyStarts.set(entry, start);
      }
      progress.status = field === 'reasoning' ? 'thinking' : 'replying';
      needsPublish = true;
      schedule();
    },

    buildFrame(requestContext, options = {}) {
      const sid = String(requestContext?.connectionId || requestContext?.sessionId || defaultConnectionId || 'default');
      const resolvedTurnId = normalizeActivityTurnId(requestContext?.turnId ?? requestContext?.turn) ?? (owner?.id === sid ? owner.turnId : null);
      if (!resolvedTurnId) throw activityError('WCU_BROKER_SCOPE', 'buildFrame requires a valid turnId.');
      const slot = ensureSlot({
        sid,
        turnId: resolvedTurnId,
        principal: requestContext?.principal ?? defaultPrincipal,
        browserSession: requestContext?.browserSession === undefined ? defaultBrowserSession : requestContext.browserSession,
        trusted: isTrustedActivityTurn(requestContext),
      });
      return buildSlotFrame(slot, { advanceSeq: Boolean(options.advanceSeq), requestContext, modeOverride: options.mode });
    },

    async publishFrame(requestContext, options = {}) {
      const sid = String(requestContext?.connectionId || requestContext?.sessionId || defaultConnectionId || 'default');
      const resolvedTurnId = normalizeActivityTurnId(requestContext?.turnId ?? requestContext?.turn) ?? (owner?.id === sid ? owner.turnId : null);
      if (!resolvedTurnId) throw activityError('WCU_BROKER_SCOPE', 'publishFrame requires a valid turnId.');
      const slot = ensureSlot({
        sid,
        turnId: resolvedTurnId,
        principal: requestContext?.principal ?? defaultPrincipal,
        browserSession: requestContext?.browserSession === undefined ? defaultBrowserSession : requestContext.browserSession,
        trusted: isTrustedActivityTurn(requestContext),
      });
      const frame = buildSlotFrame(slot, { advanceSeq: true, requestContext, modeOverride: options.mode });
      return publishActivity(frame, requestContext, { adapter: options.adapter ?? adapter, publish: options.publish, now, lingerMs });
    },

    async syncExternalActivity(requestContext, options = {}) {
      const file = options.filePath ?? externalActivityFile;
      if (!file) return null;
      const sid = String(requestContext?.connectionId || requestContext?.sessionId || defaultConnectionId || 'default');
      const resolvedTurnId = normalizeActivityTurnId(requestContext?.turnId ?? requestContext?.turn);
      if (!resolvedTurnId) throw activityError('WCU_BROKER_SCOPE', 'syncExternalActivity requires a valid turnId.');
      const slot = ensureSlot({
        sid,
        turnId: resolvedTurnId,
        principal: requestContext?.principal ?? defaultPrincipal,
        browserSession: requestContext?.browserSession === undefined ? defaultBrowserSession : requestContext.browserSession,
        trusted: isTrustedActivityTurn(requestContext),
      });
      const frame = readExternalActivityFrame(file, requestContext, {
        seq: ++frameSeq,
        now,
        lingerMs,
        mode: options.mode,
      });
      if (!frame) return null;
      slot.seq = frame.seq;
      slot.status = frame.status;
      slot.terminal = TERMINAL_STATUS_SET.has(frame.status);
      slot.terminalUntil = frame.terminalUntil;
      return publishActivity(frame, requestContext, { adapter: options.adapter ?? adapter, publish: options.publish, now, lingerMs });
    },

    async clearTurn(requestContext, options = {}) {
      const sid = String(requestContext?.connectionId || requestContext?.sessionId || defaultConnectionId || 'default');
      const resolvedTurnId = normalizeActivityTurnId(options.turnId ?? requestContext?.turnId ?? requestContext?.turn);
      if (!resolvedTurnId) throw activityError('INVALID_ARGUMENTS', 'clearTurn requires a valid turnId.');
      for (const [key, slot] of slots) {
        if (slot.connectionId === sid && slot.turnId === resolvedTurnId) slots.delete(key);
      }
      planned.delete(planKeyOf(sid, resolvedTurnId));
      return clearActivity(resolvedTurnId, requestContext, { adapter: options.adapter ?? adapter, clear: options.clear });
    },

    getState: snapshot,
    flush: () => Promise.allSettled([...pendingFrames]),

    refresh() {
      if (!closed) publish();
    },

    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      for (const rec of activeCalls.values()) {
        rec.sampler?.end();
      }
      summaries.close();
      activeCalls.clear();
      trustedTurns.clear();
      planned.clear();
      early.clear();
      slots.clear();
      owner = undefined;
      lingering = undefined;
      desktopLease = { active: false, holder: null, indicator: false };
      if (activityFile && activityFile !== externalActivityFile) {
        try { atomicJson(activityFile, { active: false, indicator: false, expiresAt: 0, locale: locale(), standaloneCooldown: true }); } catch {}
      }
    },
  };
}
