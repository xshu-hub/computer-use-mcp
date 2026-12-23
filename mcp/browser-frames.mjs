// Frame-aware CDP routing. Public element ids remain tab:number; their private
// references bind renderer, frame, document and backend node independently.
import {assertBrowserUrl} from './policy.mjs';
import {readSafeValue} from './page-values.mjs';
import {browserError, checkBrowserRequest, mapBrowserReads} from './browser-target-queue.mjs';
import {AsyncLocalStorage} from 'node:async_hooks';
const fail=message=>{throw new Error('BROWSER_ELEMENT_STALE: '+message);};
// Extension debugger sessions are short-lived. A Chromium backend node belongs
// to the renderer and document, while Runtime object handles belong to a session.
const keyOf=node=>node?.frameId?`${node.rendererRoot??node.sessionId}/${node.frameId}@${node.document}:${node.backendNodeId}`:node;
const QUIET_SCRIPT=globalThis.wcuPageOperations.QUIET_SCRIPT;
export const sameFrameNode=(left,right)=>keyOf(left)===keyOf(right);

function readTimeout(request, maximum) {
  checkBrowserRequest(request);
  return Math.max(1, Math.min(maximum, (request?.deadlineAt ?? Infinity) - Date.now()));
}

export class BrowserFrames {
  constructor(lane){this.lane=lane;this.objects=new Map();this.objectCounter=0;this.sessions=new WeakMap();this.callContext=new AsyncLocalStorage();this.groupCounter=0;}
  sessionsFor(browser){
    let sessions=this.sessions.get(browser);
    if(!sessions)this.sessions.set(browser,sessions=new Map());
    return sessions;
  }
  async scope(run){
    const group={name:'wcu-call-'+(++this.groupCounter),objects:new Set()};
    return this.callContext.run(group,async()=>{
      try{return await run();}
      finally{
        const sessions=new Map();
        for(const id of group.objects){const record=this.objects.get(id);if(record){sessions.set(record.sessionId,record);this.objects.delete(id);}}
        // Result cleanup cannot replace a successfully completed action.
        await Promise.allSettled([...sessions.values()].map(record=>this.raw(record.tab,record.sessionId,'Runtime.releaseObjectGroup',{objectGroup:group.name},500)));
      }
    });
  }
  state(tab){return tab.frames??=new Map();}
  raw(tab,session,method,params={},timeout=5000){return tab.browser.cdp.send(method,params,session,timeout);}
  node(frame,backendNodeId){
    return {frameId:frame.id,document:frame.document,sessionId:frame.sessionId,backendNodeId,
      ...(frame.rebindable&&backendNodeId?{rendererRoot:frame.rendererRoot}:{})};
  }
  key(node){return keyOf(node);}
  frame(tab,node){
    if(!node?.frameId)return null;
    const frame=this.state(tab).get(node.frameId);
    if(!frame||frame.document!==node.document||frame.sessionId!==node.sessionId)fail('The frame navigated or was removed; read it again.');
    return frame;
  }
  async refresh(tab,request){
    if(tab.refreshFrames)return tab.refreshFrames;
    const pending=this.refreshOnce(tab,request);tab.refreshFrames=pending;
    try{return await pending;}finally{if(tab.refreshFrames===pending)tab.refreshFrames=null;}
  }
  async refreshOnce(tab,request){
    const rootSession=await this.lane.session(tab),previous=this.state(tab),current=new Map();
    const sessions=this.sessionsFor(tab.browser);
    const frameTree=this.raw(tab,rootSession,'Page.getFrameTree',{},readTimeout(request,5000));
    const remoteTargets=new Map();
    const refreshTargets=async()=>{
      const {targetInfos}=await tab.browser.cdp.send('Target.getTargets',{},undefined,readTimeout(request,15000));
      for(const info of targetInfos)if(info.type==='iframe')remoteTargets.set(info.targetId,info);
    };
    const registerTree=async(frameTree)=>{
      if(!tab.browser.physicalBrowser)return;
      const frames=[];
      const collect=({frame,childFrames=[]})=>{
        frames.push(frame);
        for(const child of childFrames)collect(child);
      };
      collect(frameTree);
      await this.lane.registerDownloadFrames?.(tab,frames);
    };
    // Shared-profile transports need frame ownership before they can list
    // related targets. On a dedicated connection the reads are independent.
    const [{frameTree:tree}]=await Promise.all([frameTree,tab.browser.physicalBrowser?undefined:refreshTargets()]);
    if(tab.browser.physicalBrowser){
      await registerTree(tree);
      await refreshTargets();
    }
    checkBrowserRequest(request);
    const isFrameAllowed = (url, parentId) => {
      if (parentId == null || (!tab.browser?.allowedSite && !tab.browser?.allowlistShared)) return true;
      const text = String(url ?? '').trim();
      if (!text || /^about:(?:blank|srcdoc)$/i.test(text)) return true;
      if (/^chrome-error:/i.test(text)) return false;
      return this.lane.isAllowedInTabBrowser(text, tab.browser).allowed;
    };
    const detachFrameSession = async sid => {
      if (!sid || sid === rootSession) return;
      sessions.delete(sid);
      await tab.browser.cdp.send('Target.detachFromTarget', { sessionId: sid }).catch(() => {});
    };
    const walk=async(tree,sessionId,rendererRoot,parentId)=>{
      if(current.size>=64)throw new Error('BROWSER_FRAME_LIMIT: This page has more than 64 frames.');
      const info=tree.frame;
      if(!isFrameAllowed(info.url,parentId)){
        const old=previous.get(info.id);
        if(old?.sessionId)await detachFrameSession(old.sessionId);
        return;
      }
      let session=sessionId,renderer=rendererRoot,frameTree=tree;
      if(info.id!==rendererRoot&&remoteTargets.has(info.id)){
        const old=previous.get(info.id);
        session=old?.sessionId!==rootSession?old?.sessionId:undefined;
        if(!session||!sessions.has(session)){
          session=(await tab.browser.cdp.send('Target.attachToTarget',{targetId:info.id,flatten:true})).sessionId;
          sessions.set(session,{tab,frameId:info.id});
          try{
            await this.raw(tab,session,'Page.enable');await this.raw(tab,session,'DOM.enable');
            if(this.lane.enableFetch)await this.lane.enableFetch(tab,session);
            if(tab.browser.source==='agent'||tab.intercepting)await this.raw(tab,session,'Page.setInterceptFileChooserDialog',{enabled:true});
          }catch(error){
            sessions.delete(session);
            await tab.browser.cdp.send('Target.detachFromTarget',{sessionId:session}).catch(()=>{});
            throw error;
          }
        }
        renderer=info.id;
        frameTree=(await this.raw(tab,session,'Page.getFrameTree',{},readTimeout(request,5000))).frameTree;
        if(tab.browser.physicalBrowser){
          await registerTree(frameTree);
          await refreshTargets();
        }
      }
      const value=frameTree.frame;
      if(!isFrameAllowed(value.url,parentId)){
        await detachFrameSession(session);
        return;
      }
      if(!/^about:(?:blank|srcdoc)$/i.test(value.url??''))assertBrowserUrl(value.url||'about:blank',parentId==null?{env:this.lane.env,approvedFileUrl:tab.approvedFileUrl,grants:request?.approvalGrants,approved:request?.policyApproved===true}:{env:this.lane.env,approvedFileUrl:tab.approvedFileUrl});
      const old=previous.get(info.id);
      const frame={id:info.id,parentId:parentId??value.parentId??null,sessionId:session,rendererRoot:renderer,document:value.loaderId??info.loaderId??'',url:value.url};
      frame.rebindable=tab.browser.source==='extension'&&Boolean(frame.document);
      if(old?.document===frame.document&&old.sessionId===session)frame.world=old.world;
      current.set(frame.id,frame);
      await this.lane.registerDownloadFrames?.(tab, [frame]);
      const children=frameTree.childFrames??[];
      for(const child of children)await walk(child,session,renderer,frame.id);
      // Chromium omits OOPIFs from Page.getFrameTree. Only attach targets with
      // an explicit parent frame already verified inside this tab.
      for(const target of [...remoteTargets.values()].filter(target=>target.parentFrameId===frame.id)){
        if(!current.has(target.targetId)&&isFrameAllowed(target.url,frame.id))await walk({frame:{id:target.targetId,url:target.url}},session,renderer,frame.id);
      }
    };
    await walk(tree,rootSession,tree.frame.id,null);
    tab.frames=current;
    for(const [sid,record]of sessions)if(record.tab===tab&&!current.has(record.frameId))sessions.delete(sid);
    for(const [objectId,record]of this.objects)if(record.tab===tab&&(!current.has(record.frameId)||current.get(record.frameId).document!==record.document))this.objects.delete(objectId);
    return [...current.values()];
  }
  onEvent(browser,message){
    const sessions=this.sessionsFor(browser);
    const record=sessions.get(message.sessionId);
    if(message.method==='Target.detachedFromTarget'&&sessions.has(message.params?.sessionId)){
      const detached=message.params.sessionId;
      const item=sessions.get(detached);sessions.delete(detached);item.tab.frames?.delete(item.frameId);
      if(item.tab.dialog?.frameSession===detached)item.tab.dialog=null;
      this.lane.release?.(item.tab);
      return true;
    }
    if(!record||record.tab.browser!==browser)return false;
    const {tab}=record,{method,params={}}=message;
    if(method==='Fetch.requestPaused'){this.lane.onFetchPaused?.(tab,message.sessionId,params);return true;}
    if(method==='Page.frameNavigated'){
      const frame=tab.frames?.get(params.frame.id);if(frame){frame.document=params.frame.loaderId;frame.url=params.frame.url??frame.url;frame.world=undefined;}
      browser.lastActivity=Date.now();
    }
    if(method==='Page.frameDetached')tab.frames?.delete(params.frameId);
    if(method==='Page.javascriptDialogOpening'){
      tab.dialog={type:params.type,message:String(params.message??'').slice(0,300),frameSession:message.sessionId,...(params.type==='prompt'?{defaultPrompt:params.defaultPrompt??''}:{})};
      for(const resolve of tab.dialogWaiters.splice(0))resolve();
    }
    if(method==='Page.javascriptDialogClosed'){tab.dialog=null;this.lane.release?.(tab);}
    if(method==='Page.fileChooserOpened'){
      const frame=tab.frames?.get(record.frameId);
      tab.chooser={multiple:params.mode==='selectMultiple',...(frame&&params.backendNodeId?{input:this.lane.idFor(tab,this.node(frame,params.backendNodeId))}:{})};
    }
    return true;
  }
  invalidate(tab,info){
    const frame=tab.frames?.get(info.id);
    if(frame&&frame.document!==info.loaderId){frame.document=info.loaderId;frame.world=undefined;}
  }
  async validate(tab,node,request){
    await this.refresh(tab,request);
    const frame=this.state(tab).get(node?.frameId);
    // Only route the original backend node through a new session after reading
    // the live frame tree. Never transfer a Runtime object or match by position.
    if(frame?.rebindable&&node.rendererRoot===frame.rendererRoot&&node.document===frame.document&&
       node.sessionId!==frame.sessionId&&node.backendNodeId){
      return this.node(frame,node.backendNodeId);
    }
    this.frame(tab,node);
    return node;
  }
  prepare(tab,method,params){
    const clean={...params};let frame=null;
    const group=this.callContext.getStore();
    if(group&&method==='DOM.resolveNode')clean.objectGroup=group.name;
    if(params.backendNodeId?.frameId){frame=this.frame(tab,params.backendNodeId);clean.backendNodeId=params.backendNodeId.backendNodeId;}
    const object=this.objects.get(params.objectId);
    if(object){frame=this.frame(tab,object);clean.objectId=object.raw;}
    if(params.arguments)clean.arguments=params.arguments.map(arg=>{
      const ref=this.objects.get(arg.objectId);
      if(!ref)return arg;
      this.frame(tab,ref);
      if(frame&&ref.sessionId!==frame.sessionId)fail('Elements belong to different renderer sessions.');
      return {...arg,objectId:ref.raw};
    });
    if(method==='Page.handleJavaScriptDialog'&&tab.dialog?.frameSession)return {sessionId:tab.dialog.frameSession,params:clean,frame};
    return {sessionId:frame?.sessionId??tab.sessionId,params:clean,frame};
  }
  wrap(tab,method,result,frame){
    const context=frame??tab.frames?.get(tab.mainFrameId);
    if(!context)return result;
    const object=value=>{
      if(!value?.objectId)return;
      const virtual=`wcu-object-${++this.objectCounter}`;
      this.objects.set(virtual,{...this.node(context,0),tab,raw:value.objectId});value.objectId=virtual;
      this.callContext.getStore()?.objects.add(virtual);
    };
    object(result.object);object(result.result);
    if(result.node?.backendNodeId)result.node.backendNodeId=this.node(context,result.node.backendNodeId);
    if(method==='DOM.getNodeForLocation'&&result.backendNodeId){
      const hit=tab.frames.get(result.frameId)??context;result.backendNodeId=this.node(hit,result.backendNodeId);
    }
    if(method==='Accessibility.getPartialAXTree')for(const node of result.nodes??[])if(node.backendDOMNodeId)node.backendDOMNodeId=this.node(context,node.backendDOMNodeId);
    return result;
  }
  async readAX(tab,request,timeoutMs=15000,select){
    const budget=Math.max(1,Math.min(15000,Number.isFinite(timeoutMs)?Math.floor(timeoutMs):15000));
    const deadlineAt=Math.min(Date.now()+budget,request?.deadlineAt??Infinity);
    const rem=()=>{
      checkBrowserRequest(request);
      const ms=deadlineAt-Date.now();
      if(ms<=0)throw browserError('BROWSER_TIMEOUT',`AX read exceeded ${budget} ms`);
      return ms;
    };
    const timed=async start=>{
      const ms=rem();
      const promise=Promise.resolve().then(start);
      promise.catch(()=>{});
      let timer;
      try{
        return await Promise.race([
          promise,
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(browserError('BROWSER_TIMEOUT',`AX read exceeded ${budget} ms`)),ms);})
        ]);
      }finally{clearTimeout(timer);}
    };
    const frames=await timed(()=>this.refresh(tab,request)),merged=[];
    // Frame-owner lookup only needs the refreshed parent session. Queue it
    // alongside AX reads so a slow sibling cannot delay every owner lookup.
    const children=select?[]:frames.filter(frame=>frame.parentId);
    const reads=await mapBrowserReads(frames.concat(children),8,request,async (frame,index)=>{
      if(index<frames.length){
        return (await this.raw(tab,frame.sessionId,'Accessibility.getFullAXTree',{frameId:frame.id},rem())).nodes;
      }
      const parent=tab.frames.get(frame.parentId);
      return (await this.raw(tab,parent.sessionId,'DOM.getFrameOwner',{frameId:frame.id},rem())).backendNodeId;
    });
    if(select){
      // A flat lookup only consumes the chosen controls. It never traverses
      // parent links. Preserve frame order and document-bound references.
      for(const [index,frame] of frames.entries()){
        for(const node of reads[index])if(select(node)){
          merged.push({...node,backendDOMNodeId:this.node(frame,node.backendDOMNodeId)});
        }
      }
      return {nodes:merged,frames:frames.length};
    }
    const parents=new Set(children.map(frame=>frame.parentId));
    const owners=new Map(),roots=new Map();
    for(const [index,frame] of frames.entries()){
      const prefix=frame.id+'|';
      const fields=parents.has(frame.id)?new Map():null;
      if(fields)owners.set(frame.id,fields);
      // Avoid a variadic push for very large trees and repeated linear
      // scans of the parent tree for every iframe.
      for(const node of reads[index]){
        const decorated={...node,nodeId:prefix+node.nodeId,childIds:node.childIds?.map(id=>prefix+id)};
        if(node.backendDOMNodeId){
          decorated.backendDOMNodeId=this.node(frame,node.backendDOMNodeId);
          if(fields&&!fields.has(node.backendDOMNodeId))fields.set(node.backendDOMNodeId,decorated);
        }
        if(node.role?.value==='RootWebArea'&&!roots.has(frame.id))roots.set(frame.id,decorated);
        merged.push(decorated);
      }
    }
    for(const [index,frame] of children.entries()){
      const owner=owners.get(frame.parentId)?.get(reads[frames.length+index]);
      const child=roots.get(frame.id);
      if(owner&&child)owner.childIds=[...(owner.childIds??[]),child.nodeId];
    }
    return {nodes:merged,frames:frames.length};
  }
  async world(tab,frame,request){
    if(!frame.world)frame.world=(await this.raw(tab,frame.sessionId,'Page.createIsolatedWorld',{frameId:frame.id,worldName:'wcu-frame-read'},readTimeout(request,5000))).executionContextId;
    return frame.world;
  }
  async evaluate(tab,frame,expression,timeout=2000,request){
    const contextId=await this.world(tab,frame,request);
    return this.raw(tab,frame.sessionId,'Runtime.evaluate',{expression,contextId,returnByValue:true},readTimeout(request,timeout));
  }
  async focusedValue(tab,expression){
    const frames=await this.refresh(tab);
    let focused=frames[0];
    if(frames.length>1){
      const checks=await mapBrowserReads(frames,8,undefined,frame=>this.evaluate(tab,frame,"document.hasFocus()&&!['IFRAME','FRAME'].includes(document.activeElement?.tagName)"));
      for(let i=0;i<frames.length;i++)if(checks[i].result?.value)focused=frames[i];
    }
    return this.evaluate(tab,focused,expression);
  }
  async textContains(tab,query,request){
    const frames=await this.refresh(tab,request);
    const expression=`(()=>{const safe=${readSafeValue.toString()};const values=[document.body?.innerText||''];for(const element of document.querySelectorAll('input,textarea,select')){if(element.getClientRects().length&&getComputedStyle(element).visibility!=='hidden')values.push(safe(element));}return values.join(' ').replace(/\\s+/g,'').toLowerCase().includes(${JSON.stringify(query)})})()`;
    const contains=async frame=>{
      checkBrowserRequest(request);
      if(tab.browser.source==='extension'){
        const contextId=await this.world(tab,frame,request);
        return this.raw(tab,frame.sessionId,'WCU.containsText',{contextId,query},readTimeout(request,5000));
      }
      return this.evaluate(tab,frame,expression,2000,request);
    };
    // Keep the common main-frame hit to one read. Check remaining frames
    // in small groups and apply matches/errors in document order.
    if(frames.length&&(await contains(frames[0])).result?.value)return {result:{value:true}};
    for(let i=1;i<frames.length;i+=4){
      // Observe every rejection immediately, but consume results in frame
      // order. A later slow frame cannot time out an earlier positive hit.
      const group=frames.slice(i,i+4).map(frame=>contains(frame).then(value=>({value}),error=>({error})));
      for(const pending of group){
        const entry=await pending;
        checkBrowserRequest(request);
        if('error' in entry)throw entry.error;
        if(entry.value.result?.value)return {result:{value:true}};
      }
    }
    return {result:{value:false}};
  }
  covered(tab,detail){
    throw browserError('BROWSER_ELEMENT_COVERED', `${detail}. No input sent. Take a fresh screenshot with browserTab "${tab.key}". Use CSS viewport x/y only on a clearly visible, unobstructed part of the target. Otherwise dismiss the obstruction or scroll and inspect again before retrying.`);
  }
  async rootPoint(tab,node,point,{check=true}={}){
    let frame=this.frame(tab,node);
    if(!frame||!frame.parentId)return point;
    // Quads in a renderer are relative to that renderer's root viewport.
    // Cross-process boundaries map through the iframe's content quad, which
    // also handles CSS scale/rotation. Same-process coordinates already share
    // the root viewport, but every ancestor still needs an occlusion check.
    let result={...point};const visited=new Set();
    for(;frame?.parentId;){
      if(visited.has(frame.id))fail('Invalid frame ancestry.');visited.add(frame.id);
      const parent=tab.frames.get(frame.parentId);if(!parent)fail('The parent frame was removed.');
      const {backendNodeId}=await this.raw(tab,parent.sessionId,'DOM.getFrameOwner',{frameId:frame.id});
      if(frame.sessionId!==parent.sessionId){
        if(check){
          await this.raw(tab,parent.sessionId,'DOM.scrollIntoViewIfNeeded',{backendNodeId}).catch(()=>{});
          // The parent DOM can hit the iframe before Chromium has moved its
          // compositor input region. Give that update a turn before mapping.
          await this.raw(tab,parent.sessionId,'Runtime.evaluate',{
            expression:QUIET_SCRIPT,awaitPromise:true,returnByValue:true
          },1500).catch(()=>{});
          this.frame(tab,node);
        }
        const {model}=await this.raw(tab,parent.sessionId,'DOM.getBoxModel',{backendNodeId});
        const viewport=(await this.evaluate(tab,frame,'({width:innerWidth,height:innerHeight})')).result.value;
        const u=result.x/viewport.width,v=result.y/viewport.height,q=model.content;
        if(!(u>=0&&u<=1&&v>=0&&v<=1))throw new Error('BROWSER_ELEMENT_NOT_VISIBLE: The point is outside its frame viewport.');
        const box = result.box;
        result={x:q[0]+u*(q[2]-q[0])+v*(q[6]-q[0]),y:q[1]+u*(q[3]-q[1])+v*(q[7]-q[1])};
        if (box) {
          // Project the visible part of the outline through the same frame as the hit point.
          const left = Math.max(0, box.x), right = Math.min(viewport.width, box.x + box.width);
          const top = Math.max(0, box.y), bottom = Math.min(viewport.height, box.y + box.height);
          const bounds = axis => {
            const dx = (q[axis + 2] - q[axis]) / viewport.width;
            const dy = (q[axis + 6] - q[axis]) / viewport.height;
            return [q[axis] + Math.min(dx * left, dx * right) + Math.min(dy * top, dy * bottom),
              Math.abs(dx * (right - left)) + Math.abs(dy * (bottom - top))];
          };
          const [x, width] = bounds(0), [y, height] = bounds(1);
          if (right > left && bottom > top && width > 0 && height > 0) result.box = { x, y, width, height };
        }
      }
      if(check){
        const hit=await this.hitAt(tab,parent.sessionId,result);
        let hitFrame=tab.frames.get(hit.frameId),inside=false;
        for(;hitFrame;hitFrame=tab.frames.get(hitFrame.parentId))if(hitFrame.id===frame.id){inside=true;break;}
        if(hit.backendNodeId!==backendNodeId&&!inside)this.covered(tab,'A parent page covers the iframe');
      }
      frame=parent;
    }
    return result;
  }
  async layoutViewport(tab,session){
    const metrics=await this.raw(tab,session,'Page.getLayoutMetrics');
    return metrics.cssLayoutViewport??metrics.layoutViewport;
  }
  async hitAt(tab,session,point,viewport){
    // The DOM hit test takes document coordinates. Quads and input dispatch
    // use coordinates relative to the viewport of their renderer.
    const {pageX,pageY}=viewport??await this.layoutViewport(tab,session);
    return this.raw(tab,session,'DOM.getNodeForLocation',{
      x:Math.round(point.x+pageX),y:Math.round(point.y+pageY),
      includeUserAgentShadowDOM:false,ignorePointerEventsNone:false
    });
  }
  async hit(tab,node,point,viewport){
    const frame=this.frame(tab,node);
    const result=await this.hitAt(tab,frame?.sessionId??tab.sessionId,point,viewport);
    return this.wrap(tab,'DOM.getNodeForLocation',result,frame);
  }
  async intercept(tab,enabled){
    const sessions=new Set([tab.sessionId,...[...this.state(tab).values()].map(frame=>frame.sessionId)]);
    const results=await Promise.allSettled([...sessions].map(session=>this.raw(tab,session,'Page.setInterceptFileChooserDialog',{enabled},3000)));
    if(enabled&&results.some(result=>result.status==='rejected'))throw new Error('BROWSER_FILE_CHOOSER_GUARD: Could not suppress the native file chooser; input was not sent.');
  }
  forget(tab){
    for(const [id,record]of this.objects)if(record.tab===tab)this.objects.delete(id);
    const sessions=this.sessionsFor(tab.browser);
    for(const [sid,record]of sessions)if(record.tab===tab)sessions.delete(sid);
  }
}
