// Tool identity and action classes. Keep this module free of host/browser IO.
export const BROWSER_SESSION_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const BROWSER_SESSION_TOOLS = new Set([
  'snapshot', 'accessibility_tree', 'list_windows', 'find', 'element_info',
  'click', 'double_click', 'move', 'drag', 'scroll', 'type_text', 'keypress',
  'focus', 'invoke', 'set_value', 'activate_window', 'screenshot', 'wait_for',
  'close_window', 'batch', 'extract_table', 'evidence_bundle',
]);
export const BROWSER_SESSION_SCHEMA = Object.freeze({
  type: 'string', minLength: 1, maxLength: 64, pattern: BROWSER_SESSION_PATTERN,
  description: 'Optional case-sensitive browser workspace on this connection. Keep one stable name per task on every browser call, including discovery. Omit for the default workspace. Reusing a name shares its tabs. On batch set this once at the top level.',
});
export const TOOL_CATALOG = Object.freeze([
  {name:'health',uiOrder:0,group:'observe',readOnly:true,quiet:'always',interruptible:true,browserCapable:true},
  {name:'snapshot',uiOrder:1,group:'observe',readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'accessibility_tree',uiOrder:2,group:'observe',readOnly:true,quiet:'read',interruptible:true,backend:'tree',browserCapable:true},
  {name:'list_windows',uiOrder:1,group:'windows',lite:true,readOnly:true,quiet:'always',interruptible:true,browserCapable:true},
  {name:'find',uiOrder:3,group:'observe',lite:true,readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'element_info',uiOrder:4,group:'observe',readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'click',uiOrder:0,group:'input',lite:true,input:true,browserCapable:true},
  {name:'double_click',uiOrder:1,group:'input',input:true,browserCapable:true},
  {name:'move',uiOrder:2,group:'input',input:true,browserCapable:true},
  {name:'drag',uiOrder:3,group:'input',input:true,browserCapable:true},
  {name:'scroll',uiOrder:4,group:'input',lite:true,input:true,backgroundFirst:true,browserCapable:true},
  {name:'type_text',uiOrder:5,group:'input',lite:true,input:true,backgroundFirst:true,browserCapable:true},
  {name:'keypress',uiOrder:6,group:'input',lite:true,input:true,browserCapable:true},
  {name:'focus',uiOrder:5,group:'windows',input:true,browserCapable:true},
  {name:'invoke',uiOrder:6,group:'windows',input:true,backgroundFirst:true,browserCapable:true},
  {name:'set_value',uiOrder:7,group:'windows',input:true,backgroundFirst:true,browserCapable:true},
  {name:'activate_window',uiOrder:2,group:'windows',input:true,browserCapable:true},
  {name:'wait',uiOrder:1,group:'other',readOnly:true,quiet:'always',interruptible:true,browserCapable:true},
  {name:'ocr',uiOrder:5,group:'observe',lite:true,readOnly:true,quiet:'read',interruptible:true,desktopOnly:true},
  {name:'screenshot',uiOrder:6,group:'observe',lite:true,readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'wait_for',uiOrder:2,group:'other',lite:true,readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'close_window',uiOrder:4,group:'windows',input:true,browserCapable:true},
  {name:'move_window',uiOrder:3,group:'windows',input:true,desktopOnly:true},
  {name:'launch_app',uiOrder:0,group:'windows',lite:true,quiet:'launch',desktopOnly:true},
  {name:'batch',uiOrder:0,group:'other',lite:true,browserCapable:true},
  {name:'tools',uiOrder:3,group:'other',lite:true,management:true},
  {name:'extract_table',uiOrder:7,group:'observe',readOnly:true,quiet:'read',interruptible:true,browserCapable:true},
  {name:'evidence_bundle',uiOrder:8,group:'observe',quiet:'read',interruptible:true,browserCapable:true}
].map(Object.freeze));

export const TOOL_NAMES = Object.freeze(TOOL_CATALOG.map(tool=>tool.name));
// Host hooks can see a namespaced call. The MCP wire accepts only catalog names.
export function hostToolName(name) {
  return typeof name === 'string' ? name.replace(/^mcp__cu-mcp__/, '') : '';
}
export function isHostTool(name) {
  return TOOL_NAMES.includes(hostToolName(name));
}
export const LITE_TOOL_NAMES = Object.freeze(TOOL_CATALOG.filter(tool=>tool.lite).map(tool=>tool.name));
export const DESKTOP_ONLY_TOOLS = new Set(TOOL_CATALOG.filter(tool=>tool.desktopOnly).map(tool=>tool.name));
export const BROWSER_CAPABLE_TOOLS = new Set(TOOL_CATALOG.filter(tool=>tool.browserCapable).map(tool=>tool.name));
export const DESKTOP_SHARED_PROPS = new Set([
  'observationToken', 'windowId', 'windowTitle', 'processId', 'nativeWindowHandle', 'activate',
  'viewMode', 'includeOffscreen', 'visualRegion', 'vision',
  'detailLevel', 'treeTimeoutMs', 'maxBytes'
]);
export const DESKTOP_EXTRA_PROPS = Object.freeze({
  snapshot: ['scope', 'captureWindow', 'maxDepth'],
  accessibility_tree: ['scope', 'treeDeltaBase', 'maxDepth'],
  list_windows: ['includeInvisible', 'maxWindows'],
  find: ['scope', 'ocrFallback', 'maxDepth', 'maxNodes'],
  element_info: ['x', 'y'],
  click: ['dispatch'],
  double_click: ['dispatch'],
  type_text: ['method', 'focusMode', 'restoreClipboard'],
  keypress: ['thenKeys', 'intervalMs', 'dispatch'],
  invoke: ['action', 'fallbackClick'],
  set_value: ['fallbackType', 'restoreClipboard'],
  screenshot: ['scope'],
  wait_for: ['scope', 'maxDepth', 'maxNodes']
});
export function pruneToolSchemaForComponents(schema, shortName, { computerUseEnabled = true, browserEnabled = true } = {}) {
  if (!schema || typeof schema !== 'object' || (computerUseEnabled && browserEnabled)) return schema;
  const props = schema.properties && typeof schema.properties === 'object' ? { ...schema.properties } : undefined;
  if (!props) return schema;
  if (!computerUseEnabled) {
    for (const key of DESKTOP_SHARED_PROPS) delete props[key];
    for (const key of DESKTOP_EXTRA_PROPS[shortName] ?? []) delete props[key];
    if (shortName === 'wait_for') {
      props.condition = { type: 'string', enum: ['element', 'text'], default: 'element' };
    }
  }
  if (!browserEnabled) {
    delete props.browserTab;
    delete props.browserSession;
    delete props.observationRef;
    if (['click', 'scroll', 'set_value'].includes(shortName)) delete props.includeScreenshot;
    if (shortName === 'click') {
      delete props.modifiers;
      delete props.expectText;
    }
  }
  const next = { ...schema, properties: props };
  if (Array.isArray(schema.required)) {
    next.required = schema.required.filter(key => Object.hasOwn(props, key));
  }
  return next;
}
export const INPUT_ACTIONS = new Set(TOOL_CATALOG.filter(tool=>tool.input).map(tool=>tool.name));
export const BACKGROUND_FIRST = new Set(TOOL_CATALOG.filter(tool=>tool.backgroundFirst).map(tool=>tool.name));
export const INTERRUPTIBLE_ACTIONS = new Set(TOOL_CATALOG.filter(tool=>tool.interruptible).flatMap(tool=>[tool.name,tool.backend??tool.name]));
const byAction = new Map(TOOL_CATALOG.flatMap(tool=>[[tool.name,tool],...(tool.backend?[[tool.backend,tool]]:[])]));
export function isToolAvailableForComponents(name,{computerUseEnabled=true,browserEnabled=true}={}) {
  const tool=byAction.get(name);
  if(!tool)return false;
  if(tool.management)return true;
  if(name==='extract_table'||name==='evidence_bundle')return Boolean(browserEnabled);
  if(tool.desktopOnly)return Boolean(computerUseEnabled);
  return Boolean(computerUseEnabled||browserEnabled);
}

export const ELEMENT_ID = /^(?:web:)?(t[0-9a-z]+):(\d+|address)$/;
// A plain new-tab prefers a connected browser. agent:new-tab always opens
// a dedicated tab. An explicit browser id selects that browser.
export const NEW_TAB = /^(?:(b[0-9a-z]+|agent):)?new-tab$/;
export const USER_CONNECT = /^(b[0-9a-z]+):connect$/;
export const LIBRARY_TARGET = /^(b[0-9a-z]+):library-(bookmarks|history|sessions|topSites|downloads|result)$/;
export function isBrowserElementId(id) {
  return typeof id==='string'&&(ELEMENT_ID.test(id)||NEW_TAB.test(id)||USER_CONNECT.test(id)||LIBRARY_TARGET.test(id));
}
export function isBrowserCall(args) {
  return !!args&&((args.browserTab!==undefined&&args.browserTab!=='desktop')||isBrowserElementId(args.elementId));
}

export function isQuietCall(action,args={}) {
  const kind=byAction.get(action)?.quiet;
  if(isBrowserCall(args)||kind==='always')return true;
  if(!args||args.activate===true)return false;
  if(kind==='launch')return !String(args.arguments??'').trim()&&!/\.lnk$/i.test(args.target??'');
  if(kind==='read')return true;
  if((['click','double_click','keypress'].includes(action)&&args.dispatch==='background')||(action==='type_text'&&args.method==='background'))return true;
  if(action==='type_text')return (args.method??'auto')==='auto'&&args.focusMode!=='main';
  if(args.elementId===undefined||args.elementId===null)return false;
  if(BACKGROUND_FIRST.has(action))return true;
  return action==='click'&&(args.dispatch??'auto')==='auto'&&(args.button??'left')==='left';
}
export function toolAnnotations(name) {
  const tool=byAction.get(name);
  if(!tool)throw Error('Tool missing from catalog: '+name);
  return {
    readOnlyHint:tool.readOnly===true,
    destructiveHint:!tool.readOnly&&!tool.management,
    idempotentHint:tool.readOnly===true||tool.management===true,
    openWorldHint:tool.management!==true
  };
}

// The first-call plan check is shared by stdio and the progress tracker.
export function isDesktopTool(name=''){
  const tool = hostToolName(name);
  return tool !== 'health' && tool !== 'tools' && TOOL_NAMES.includes(tool);
}

export const PLAN_REQUIRED="PLAN_REQUIRED: Nothing was done. The first Computer Use MCP call of each turn must include plan, the turn's 3–6 main tasks, short, in the user's language, and task, the 1-based plan task it serves. Repeat this call with plan and task.";
export const hasPlan=args=>Array.isArray(args.plan)&&args.plan.some(item=>typeof item==='string'&&item.trim());
export const planRequiredResult=()=>({isError:true,content:[{type:'text',text:'Error: '+PLAN_REQUIRED}],error:{message:PLAN_REQUIRED}});
