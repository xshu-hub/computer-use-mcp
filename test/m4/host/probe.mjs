import assert from 'node:assert/strict';
import './contracts.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { element, prefix } from '../tools-client.mjs';
import { fixture, relay } from './fixture.mjs';
import { value, rule } from './site.mjs';
import { toolsFor } from './policy.mjs';

const task = process.argv[2] ?? 'stale';
assert.ok(['stale', 'desktop', 'form', 'workflow', 'learn'].includes(task));
const check = await fixture(task, true, async ({ manifest, workspace, urls, hwnd }) => {
  const client = new McpTestClient(process.execPath, [relay, manifest], { cwd: workspace });
  const call = async (name, args = {}, negative = false) => {
    const response = await client.call(prefix + name, args);
    assert.equal(!!response.isError, negative, response.content[0].text.slice(0, 330));
    return { meta: JSON.parse(negative ? '{}' : response.content[0].text), page: response.content.slice(1).map(t => t.text).join('\n') };
  };
  try {
    await client.init();
    const names = (await client.request('tools/list')).tools.map(t => t.name);
    assert.deepEqual(new Set(names), new Set(toolsFor(task).map(a => prefix + a)));
    const list = await call('list_windows');
    if (hwnd) {
      assert.deepEqual(list.meta.windows.map(w => w.nativeWindowHandle), [hwnd]);
      const target = { nativeWindowHandle: hwnd };
      const found = (await call('find', { ...target, query: 'native needle' })).meta.results[0];
      await call('set_value', { nativeWindowHandle: 0, elementId: found.id, value }, true);
      await call('set_value', { ...target, elementId: found.id, value });
      const updated = await call('element_info', { ...target, elementId: found.id, detailLevel: 'full' });
      assert.equal(updated.meta.element.value, value);
      return;
    }
    await call('set_value', { elementId: 'agent:new-tab', value: 'https://outside.invalid/' }, true);
    const opened = await call('set_value', { elementId: 'agent:new-tab', value: urls[0] });
    const browserTab = opened.meta.opened.id;
    if (task === 'workflow') {
      const testCase = { operation: 'run', name: 'Verify entry form' };
      assert.equal((await call('batch', { browserTab, testCase })).meta.ok, true);
    }
    const read = async () => (await call('accessibility_tree', { browserTab })).page;
    const input = async () => element(await read(), /textbox "Test entry"/);
    if (task === 'stale') {
      const old = opened.page.includes('Test entry') ? element(opened.page, /textbox "Test entry"/) : await input();
      await call('set_value', { elementId: old, value }, true);
    }
    await call('set_value', { elementId: await input(), value });
    await call('click', { elementId: element(await read(), /button "Commit"/) });
    assert.ok((await read()).includes('Saved ' + value));
    if (task === 'learn') {
      const experience = { operation: 'save', kind: 'do', note: rule };
      assert.equal((await call('batch', { browserTab, experience })).meta.ok, true);
    }
    await call('close_window', { browserTab });
  } finally {
    await client.closeAsync(10000);
    if (client.stderr) console.error(client.stderr.slice(-800));
  }
});
console.log({ task, delivered: check.delivered, post: check.post, notes: check.notes,
  errors: check.events.filter(e => e.error).map(e => [e.action, e.error, e.stale]) });
if (task === 'desktop') assert.equal(check.delivered, true);
else assert.deepEqual(check.post, [{ page: 0, correct: true }]);
if (task === 'stale') assert.ok(check.changed && check.events.some(e => e.stale));
assert.equal(check.notes, task === 'learn' ? 1 : 0);
if (task === 'learn') assert.equal(check.recalled, true);
