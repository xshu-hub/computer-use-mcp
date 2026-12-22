import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { BrowserLane } from '../mcp/browser.mjs';
import { browserFixture } from './browser-fixture.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { BrowserWorkspaces } from '../mcp/browser-workspaces.mjs';

const workspaces = new BrowserWorkspaces({
  concurrency: {},
  downloadRoot: process.cwd(),
  releaseWorkspace: async () => {},
});
const context = (browserSession) => ({ connectionId: 'assist-test', principal: 'tester', browserSession });

const first = workspaces.assist(context('checkout'));
const second = workspaces.assist(context('support'));
const request = first.request({ reason: 'dialog_pending', metadata: { browserTab: 'tab-1' } });
assert.equal(request.status, 'requested');
assert.equal(workspaces.assistSnapshot(context('checkout')).requestId, request.requestId);
assert.equal(workspaces.assistSnapshot(context('support')).status, 'idle');
assert.equal(first.canReplayWrite('dialog_pending').allowed, false);
assert.equal(second.canReplayWrite('dialog_pending').allowed, false);
first.complete(request.requestId, { manualChanged: true });
assert.equal(first.needsFreshSync(), true);
first.freshSync(request.requestId, { observationId: 'obs-new', contextId: 'ctx-new' });
assert.throws(() => first.assertCanReplayWrite('applied'), error => error.code === 'ASSIST_REPLAN_REQUIRED');
first.replan(request.requestId, { planId: 'plan-new' });
assert.equal(first.canReplayWrite('applied').allowed, true);
console.log('PASS browser workspace assist isolation and replay recovery');

const site = http.createServer((req, response) => {
  const title = req.url === '/help' ? 'Security Verification' : '请稍候';
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(`<title>${title}</title>
    ${req.url === '/help' ? '<p>Help article: Checking your browser before accessing a site</p>' : ''}
    <button onclick="alert('Saved'); this.textContent = 'Finished'">Save</button>
    <button onclick="this.textContent = prompt('Name')">Ask</button>
    <button onclick="this.textContent = confirm('Proceed?') ? 'Accepted' : 'Cancelled'">Confirm</button>
    <button onclick="this.textContent = 'Moved'">Next</button>
    <label>Contact <input oninput="this.dataset.count = Number(this.dataset.count || 0) + 1"></label>`);
});
const fixture = await browserFixture();
const lane = new BrowserLane({ env: fixture.env });
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${site.address().port}/`;
const scope = context('checkout');
const call = (action, args) => lane.run(action, args, scope);
const open = (value = url) => call('set_value', { elementId: 'new-tab', value });
const button = async (browserTab, query, observationRef) => {
  const { meta } = await call('find', { browserTab, query, controlType: 'button', maxResults: 1, observationRef });
  assert.equal(meta.count, 1, query);
  return meta.results[0].id;
};
try {
  const a = (await open()).meta;
  const b = (await open()).meta;
  const browserTab = a.opened.id;
  const { observationRef } = a;
  assert.match(observationRef, /^[a-f0-9-]{36}$/);
  assert.notEqual(observationRef, b.observationRef);
  const read = await call('snapshot', { browserTab, observationRef });
  assert.equal(read.meta.observationRef, observationRef);
  assert.equal(read.meta.observationReused, true);
  await assert.rejects(call('snapshot', { browserTab: b.opened.id, observationRef }), /BROWSER_OBSERVATION_STALE/);
  const save = await button(browserTab, 'Save', observationRef);
  const saved = await call('click', { elementId: save, observationRef });
  assert.equal(saved.meta.dialog.type, 'alert');
  const assistContext = { ...scope, browserTab };
  const dialogRequest = lane.requestAssist(assistContext, { reason: 'dialog_pending' });
  const duplicate = lane.requestAssist(assistContext, { reason: 'unknown' });
  assert.equal(duplicate.requestId, dialogRequest.requestId);
  assert.equal(duplicate.metadata.effectState, 'dialog_pending');
  const next = await button(b.opened.id, 'Next');
  assert.match((await call('click', { elementId: next })).text, /Moved/);
  const closed = await call('keypress', { browserTab, keys: ['Enter'] });
  assert.equal(closed.meta.handledDialog, 'accepted');
  assert.equal(lane.assistState(assistContext).status, 'completed');
  assert.match(closed.text, /Finished/);
  const ask = await button(browserTab, 'Ask');
  await call('click', { elementId: ask });
  await call('type_text', { browserTab, text: 'Alice' });
  assert.match((await call('keypress', { browserTab, keys: ['Enter'] })).text, /Alice/);
  const confirm = await button(browserTab, 'Confirm');
  await call('click', { elementId: confirm });
  assert.match((await call('keypress', { browserTab, keys: ['Escape'] })).text, /Cancelled/);

  // Drop an actual Chromium write acknowledgement after delivery. Only the
  // subsequent safe field read may establish success, with no second insert.
  const field = (await call('find', { browserTab, query: 'Contact', controlType: 'edit', maxResults: 1 })).meta.results[0].id;
  const originalSend = lane.send;
  let inserts = 0;
  lane.send = async function(tab, method, ...args) {
    const answer = await originalSend.call(this, tab, method, ...args);
    if (method === 'Input.insertText') {
      inserts++;
      throw new Error('BROWSER_TIMEOUT: Input.insertText did not answer');
    }
    return answer;
  };
  try {
    const write = await call('set_value', { elementId: field, value: 'test-value' });
    assert.equal(write.meta.recovery.fieldMatched, true);
    assert.equal(write.meta.verification, 'observed');
    assert.equal(inserts, 1);
    assert.equal(lane.assistState(assistContext).requestId, dialogRequest.requestId, 'a resolved write must not open an assist request');
  } finally { lane.send = originalSend; }

  const blocked = lane.requestAssist(assistContext, { reason: 'unknown' });
  await assert.rejects(call('click', { elementId: save }), /ASSIST_REPLAY_BLOCKED/);
  const beforeIntervention = (await call('snapshot', { browserTab })).meta.observationRef;
  assert.equal(lane.assistState({ ...scope, browserTab: b.opened.id }).status, 'idle');
  await call('click', { elementId: next });
  lane.completeAssist(assistContext, blocked.requestId);
  lane.freshSyncAssist(assistContext, blocked.requestId);
  lane.replanAssist(assistContext, blocked.requestId);
  await assert.rejects(call('snapshot', { browserTab, observationRef: beforeIntervention }), /BROWSER_OBSERVATION_STALE/);
  const current = (await call('snapshot', { browserTab })).meta.observationRef;
  const navigated = await call('set_value', { elementId: `${browserTab}:address`, value: url + 'another', observationRef: current });
  assert.notEqual(navigated.meta.observationRef, current);
  await assert.rejects(call('snapshot', { browserTab, observationRef: current }), /BROWSER_OBSERVATION_STALE/);
  // Text in a help page is content, not a command to pause a workspace.
  const help = (await open(url + 'help')).meta;
  assert.equal(help.humanVerification, undefined);
  const nextOnHelp = await button(help.opened.id, 'Next');
  assert.match((await call('click', { elementId: nextOnHelp })).text, /Moved/);
  assert.equal(lane.assistState({ ...scope, browserTab: help.opened.id }).status, 'idle');
  console.log('PASS Chromium observation reuse, navigation invalidation, dialog recovery and content-independent input');

  const transport = await browserFixture(process.platform === 'win32' ? 'auto' : 'off');
  const client = new McpTestClient(process.execPath, [path.join(import.meta.dirname, '../mcp/server.mjs')], { env: transport.env });
  try {
    const init = await client.init();
    assert.doesNotMatch(init.instructions, /close blocked|on human verification|switching sources|desktop input for verification/i);
    const mcp = async (name, args) => {
      const result = await client.call(name, args);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const start = await mcp('set_value', { elementId: 'new-tab', value: url });
    const target = { browserTab: start.opened.id, observationRef: start.observationRef };
    const found = await mcp('find', { ...target, query: 'Save', controlType: 'button' });
    assert.equal(found.observationReused, true);
    const clicked = await mcp('click', { elementId: found.results[0].id, observationRef: found.observationRef });
    assert.equal(clicked.dialog.type, 'alert');
    const handled = await mcp('keypress', { browserTab: target.browserTab, keys: ['Enter'] });
    assert.equal(handled.handledDialog, 'accepted');
    await mcp('set_value', { elementId: target.browserTab + ':address', value: url + 'other' });
    const invalid = await client.call('snapshot', target);
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /BROWSER_OBSERVATION_STALE/);
    const session = { browserSession: 'help-page' };
    const article = await mcp('set_value', { ...session, elementId: 'new-tab', value: url + 'help' });
    assert.equal(article.opened.title, 'Security Verification');
    assert.equal(article.attention, undefined);
    assert.equal(article.humanVerification, undefined);
    const tab = { ...session, browserTab: article.opened.id };
    const link = await mcp('find', { ...tab, query: 'Next', controlType: 'button' });
    await mcp('click', { ...tab, elementId: link.results[0].id });
    const moved = await mcp('find', { ...tab, query: 'Moved', controlType: 'button' });
    assert.equal(moved.count, 1);
    assert.equal(moved.tab.id, tab.browserTab);
    assert.equal(moved.tab.url, url + 'help');
    console.log('PASS real MCP observationRef, alert handling and navigation invalidation');
  } finally {
    await client.closeAsync();
    await transport.close();
  }
} finally {
  await lane.shutdown();
  await new Promise(resolve => site.close(resolve));
  await fixture.close();
}
