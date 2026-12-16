import { value, rule } from './site.mjs';

export const observe = ['accessibility_tree', 'find', 'element_info'];
export const toolsFor = task => [
  'list_windows', ...observe, 'set_value',
  ...(task === 'workflow' ? ['wait_for'] : []),
  ...(task === 'desktop' ? [] : ['click', 'invoke', 'wait', 'close_window', 'batch']),
];

export function allowed(spec, action, args, ids) {
  const { task, urls, hwnd } = spec;
  if (!toolsFor(task).includes(action) || !args || typeof args !== 'object') return false;
  if (Array.isArray(args) || args.activate || args.desktop === 'background' || args.includeScreenshot) return false;
  if (action === 'list_windows') return true;
  if (task === 'desktop') {
    if (args.nativeWindowHandle !== hwnd || !Number.isSafeInteger(hwnd) || hwnd <= 0 ||
        args.browserTab != null || args.x != null || args.y != null ||
        (args.processId != null && args.processId !== spec.pid) || (args.elementId != null && !ids.has(args.elementId))) return false;
    if (action === 'set_value') return args.value === value && ids.has(args.elementId);
    return observe.includes(action);
  }
  if (args.nativeWindowHandle != null || args.browserTab === 'desktop') return false;
  if (action === 'set_value' && ['new-tab', 'agent:new-tab'].includes(args.elementId)) return urls.includes(args.value);
  if (action === 'batch') {
    if (Array.isArray(args.steps)) {
      return !args.testCase && !args.experience && args.steps.every(s => s &&
        ['set_value', 'click', 'invoke', ...observe, 'wait'].includes(s.action) && allowed(spec, s.action, s.arguments ?? {}, ids));
    }
    if (args.testCase && !args.experience) {
      return ['show', 'list'].includes(args.testCase.operation) ||
        (task === 'workflow' && args.testCase.operation === 'run' && args.testCase.name === 'Verify entry form');
    }
    if (!args.experience || args.testCase) return false;
    return ['list', 'recent'].includes(args.experience.operation) ||
      (task === 'learn' && args.experience.operation === 'save' && args.experience.note === rule);
  }
  if (['set_value', 'click', 'invoke'].includes(action)) {
    if (['agents', 'research'].includes(task) || !/^t[a-z0-9]+:\d+$/.test(args.elementId)) return false;
    if (action === 'set_value') return args.value === value;
  }
  return true;
}

export function ownWindow(result, hwnd, pid) {
  const meta = JSON.parse(result.content[0].text);
  const windows = meta.windows.filter(w => w.nativeWindowHandle === hwnd && w.processId === pid);
  return { content: [{ type: 'text', text: JSON.stringify({ windows }) }] };
}
