// Protocol fixtures for large pages, slow endpoints and bounded in-flight reads.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { browserFixture } from './browser-fixture.mjs';
import { McpTestClient } from './mcp-test-client.mjs';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { BrowserLane } from '../mcp/browser.mjs';
import { BrowserFrames } from '../mcp/browser-frames.mjs';
import '../extension/debug-policy.js';
import { mapBrowserReads, pollBrowserCondition } from '../mcp/browser-target-queue.mjs';

const sequence = n => Array.from({ length: n }, (_, i) => i);
const lane = new BrowserLane({ env: { WCU_BROWSER_ATTACH_USER: '0', WCU_BROWSER_EXTENSION: '0' } });
try {
  // A slow endpoint must not prevent the others from starting. Partial
  // failure omits only the failed endpoint and keeps discovery order.
  const browsers = sequence(12).map(i => ({ key: 'b' + i, name: 'browser ' + i, source: 'agent',
    pid: 4000 + i, cdp: { closed: false }, headless: true }));
  lane.discover = async () => browsers;
  lane.userCandidate = async () => null;
  lane.userDefaultApp = async () => null;
  const first = Promise.withResolvers(), started = [];
  let active = 0, peak = 0;
  lane.pages = async browser => {
    started.push(browser.key);
    peak = Math.max(peak, ++active);
    try {
      if (browser === browsers[0]) await first.promise;
      if (browser === browsers[3]) throw new Error('one connection failed');
      return [{ key: 't' + browser.key, title: browser.name, url: 'https://example.test/', browser }];
    } finally { active--; }
  };
  const listing = lane.annotateWindows({ windows: browsers.map(({ pid }) => ({ processId: pid })) });
  await yieldTurn();
  assert.equal(started.length, 12);
  first.resolve();
  const result = await listing;
  assert.ok(peak > 1 && peak <= 4);
  assert.deepEqual(result.browserLane.browsers.map(b => b.id), browsers.filter((_, i) => i !== 3).map(b => b.key));
  assert.equal(result.windows[3].browser, undefined);
  assert.equal(result.windows[11].browser, browsers[11].key);

  // Simulate a form with protected values, mixed metadata and failed probes.
  const nodes = sequence(4096).map(i => ({
    backendDOMNodeId: i + 1, value: { value: 'field-' + i }, name: { value: 'field-' + i },
  }));
  nodes[0].properties = [{ name: 'protected', value: { value: true } }];
  delete nodes[0].backendDOMNodeId;
  let probes = 0;
  active = peak = 0;
  lane.send = async (_tab, method, { backendNodeId }) => {
    const id = backendNodeId.backendNodeId ?? backendNodeId;
    assert.equal(method, 'DOM.describeNode');
    probes++;
    peak = Math.max(peak, ++active);
    await yieldTurn();
    active--;
    if (id === 4) throw new Error('detached');
    return { node: { attributes: id === 2 ? ['type', 'password'] : id === 3 ? ['autocomplete', 'one-time-code'] : [] } };
  };
  await lane.redactNodes({}, nodes);
  assert.equal(probes, nodes.length - 1);
  assert.ok(peak > 1 && peak <= 32);
  for (const item of nodes.slice(0, 4)) {
    assert.match(item.value.value, /^\[redacted/);
    assert.equal(item.name.value, item.value.value);
  }
  assert.equal(nodes.at(-1).value.value, 'field-4095');
  const controller = new AbortController();
  const previous = probes;
  const cancelled = lane.redactNodes({}, nodes, undefined, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, /COMPUTER_USE_CANCELLED/);
  await yieldTurn();
  assert.equal(active, 0);
  assert.ok(probes - previous <= 32);

  // The extension has its own debugger connection. It must mask sensitive
  // fields before crossing native messaging, without a page-sized burst.
  const domFields = sequence(2048).map(i => ({ nodeId: String(i), backendDOMNodeId: i + 1,
    value: { value: 'entry-' + i }, name: { value: 'entry-' + i } }));
  domFields[0].properties = [{ name: 'protected', value: { value: true } }];
  delete domFields[1].backendDOMNodeId;
  delete domFields[5].value;
  let debuggerActive = 0, debuggerPeak = 0, debuggerReads = 0;
  const protectedTree = await globalThis.wcuDebugPolicy.command('Accessibility.getFullAXTree', {}, async (method, params) => {
    if (method === 'Accessibility.getFullAXTree') return { nodes: domFields };
    assert.equal(method, 'DOM.describeNode');
    debuggerReads++;
    debuggerPeak = Math.max(debuggerPeak, ++debuggerActive);
    await yieldTurn();
    debuggerActive--;
    const id = params.backendNodeId;
    if (id === 3) throw new Error('field was detached');
    return { node: { attributes: id === 4 ? ['type', 'password'] : id === 5 ? ['autocomplete', 'one-time-code'] : [] } };
  });
  assert.equal(debuggerActive, 0);
  assert.equal(debuggerReads, domFields.length - 3);
  assert.ok(debuggerPeak > 1 && debuggerPeak <= 32);
  assert.deepEqual(protectedTree.nodes.map(node => node.nodeId), domFields.map(node => node.nodeId));
  for (const node of protectedTree.nodes.slice(0, 5)) {
    assert.equal(node.value.value, '[redacted]');
    assert.equal(node.name.value, '[redacted]');
  }
  assert.equal(protectedTree.nodes.at(-1).value.value, 'entry-2047');

  // A typed lookup needs no frame-owner links and must never query
  // unrelated form fields. A matching textbox still goes through redaction.
  const lookupTab = { key: 'tsearch', document: 'page', url: 'https://example.test/',
    browser: browsers[0], frames: new Map() };
  const root = { id: 'root', sessionId: 's0', document: 'page' };
  const subframe = { id: 'sub', sessionId: 's1', document: 'other', parentId: root.id };
  lookupTab.frames.set(root.id, root);
  lookupTab.frames.set(subframe.id, subframe);
  lane.frames.refresh = async () => [root, subframe];
  const fields = sequence(1024).map(i => ({ role: { value: 'textbox' }, backendDOMNodeId: i + 1,
    name: { value: 'Field ' + i }, value: { value: 'Record ' + i } }));
  lane.frames.raw = async (_tab, sessionId, method) => {
    assert.equal(method, 'Accessibility.getFullAXTree');
    return { nodes: sessionId === root.sessionId ? fields : [
      { role: { value: 'button' }, backendDOMNodeId: 2, name: { value: 'Confirm' } },
      { role: { value: 'button' }, backendDOMNodeId: 3, name: { value: 'Confirm' }, ignored: true },
    ] };
  };
  let checkedLocation = 0;
  lane.checkLocation = async () => { checkedLocation++; };
  const beforeFind = probes;
  const button = await lane.find(lookupTab, { controlType: 'button', query: 'Confirm', maxResults: 5 });
  assert.equal(probes, beforeFind);
  assert.equal(button.meta.count, 1);
  const number = Number(button.meta.results[0].id.split(':')[1]);
  assert.equal(lane.nodeFor(lookupTab, number).sessionId, subframe.sessionId);
  fields[1].value.value = 'protected-value';
  const hidden = await lane.find(lookupTab, { controlType: 'edit', query: 'protected-value', maxResults: 1 });
  assert.equal(hidden.meta.count, 0);
  assert.equal(checkedLocation, 2);

  // A batch targeting a button on a dense form need not inspect all the
  // textboxes. Keep nested-match suppression, and still redact matching
  // fields, row siblings and the identities needed by match:all.
  lookupTab.dialogWaiters = [];
  lane.frames.refresh = async () => [root];
  const form = fields.map((node, index) => ({ ...node, nodeId: 'field' + index }));
  lane.frames.raw = async () => ({ nodes: [
    { nodeId: 'doc', role: { value: 'RootWebArea' }, childIds: ['save', ...form.map(field => field.nodeId)] },
    { nodeId: 'save', role: { value: 'button' }, backendDOMNodeId: 5000, name: { value: 'Save' }, childIds: ['label'] },
    { nodeId: 'label', role: { value: 'StaticText' }, backendDOMNodeId: 5001, name: { value: 'Save' } },
    ...form,
  ] });
  const locate = async locator => (await lane.locate(lookupTab, { locator }, {})).meta;
  const beforeLocate = probes;
  for (const match of [undefined, 'one', 'first']) {
    const hit = await locate({ controlType: 'button', text: 'Save', match });
    assert.equal(hit.count, 1);
    assert.equal(hit.matches[0].name, 'Save');
    assert.equal(hit.knownTypedRefs, undefined);
    assert.equal(hit.matches[0].targetSig, undefined);
  }
  assert.equal(probes, beforeLocate);
  const save = await locate({ text: 'Save' });
  assert.equal(save.count, 1);
  assert.equal(save.matches[0].role, 'button');
  assert.equal((await locate({ controlType: 'Edit', text: 'protected-value' })).count, 0);
  const secret = await locate({ controlType: 'Edit', text: 'Field 1', exact: true });
  assert.equal(secret.count, 1);
  assert.match(secret.matches[0].value, /^\[redacted/);
  for (const locator of [{ match: 'all' }, { rowText: 'group' }]) {
    const beforeFull = probes;
    const full = await locate({ controlType: 'button', ...locator });
    assert.equal(probes - beforeFull, fields.length);
    assert.equal(full.knownTypedRefs.length, 1);
    if (locator.match === 'all') assert.ok(full.matches[0].targetSig);
  }
  assert.equal(lookupTab.dialogWaiters.length, 0);

  // Multiple frame trees can finish out of order. The root and each
  // iframe must remain linked to the correct renderer and document.
  const frames = new BrowserFrames({});
  const list = sequence(65).map(i => ({
    id: 'f' + i, sessionId: 's' + i, document: 'd' + i, parentId: i ? 'f0' : null,
  }));
  const tab = { frames: new Map(list.map(frame => [frame.id, frame])) };
  frames.refresh = async () => list;
  let reads = 0;
  active = peak = 0;
  frames.raw = async (_tab, sessionId, method, { frameId }) => {
    const i = Number(frameId.slice(1));
    peak = Math.max(peak, ++active);
    reads++;
    await yieldTurn();
    if (i % 2 === 0) await yieldTurn();
    active--;
    if (method === 'DOM.getFrameOwner') {
      assert.equal(sessionId, 's0');
      return { backendNodeId: i + 100 };
    }
    assert.equal(sessionId, 's' + i);
    const root = { nodeId: 'root', role: { value: 'RootWebArea' }, backendDOMNodeId: 1 };
    return { nodes: i ? [root] : [root, ...list.slice(1).map((_, n) => ({
      nodeId: 'frame' + (n + 1), backendDOMNodeId: n + 101, childIds: [],
    }))] };
  };
  const tree = await frames.readAX(tab, {});
  assert.equal(tree.frames, 65);
  assert.equal(reads, 129);
  assert.ok(peak > 1 && peak <= 8);
  for (let i = 1; i < list.length; i++) {
    assert.deepEqual(tree.nodes[i].childIds, ['f' + i + '|root']);
    assert.equal(tree.nodes[64 + i].backendDOMNodeId.sessionId, 's' + i);
  }
  // An owner read uses its parent session even when a sibling AX
  // response is pending, with one shared bound for both kinds of work.
  const slowTree = Promise.withResolvers();
  let ownerRead = false;
  frames.refresh = async () => list.slice(0, 3);
  frames.raw = async (_tab, sessionId, method, { frameId }) => {
    if (method === 'DOM.getFrameOwner') {
      assert.equal(sessionId, 's0');
      ownerRead = true;
      return { backendNodeId: 3 };
    }
    if (frameId === 'f1') await slowTree.promise;
    return { nodes: [] };
  };
  const concurrentTree = frames.readAX(tab, {});
  await yieldTurn();
  slowTree.resolve();
  const overlapped = ownerRead;
  await concurrentTree;
  assert.equal(overlapped, true);

  frames.refresh = async () => list.slice(0, 1);
  frames.raw = async () => ({ nodes: sequence(140000).map(nodeId => ({ nodeId })) });
  const large = await frames.readAX(tab, {});
  assert.equal(large.nodes.at(-1).nodeId, 'f0|139999');

  // The outline itself must also handle deep wrappers and invalid cyclic
  // edges while keeping the full change baseline beyond the display limit.
  const nested = sequence(12001).map(i => ({
    nodeId: i, backendDOMNodeId: i + 1000, childIds: [i + 1],
    role: { value: i === 0 ? 'RootWebArea' : i === 12000 ? 'button' : i % 2 ? 'list' : 'generic' },
    name: { value: i === 12000 ? 'Nested control' : '' },
  }));
  nested.at(-1).childIds = [0, 1];
  lane.frames.readAX = async () => ({ nodes: nested });
  const deep = await lane.outline(lookupTab, 5);
  assert.equal(deep.lines.length, 5);
  assert.equal(deep.allLines.length, 6001);
  assert.equal(deep.allLines.at(-1).depth, 6000);
  assert.match(deep.allLines.at(-1).text, /Nested control/);

  // A document larger than the 20k reference cache must not invalidate
  // its first line just by being read. Diffs past the visible range still
  // expose a usable id without materializing ids for the entire document.
  const wideTab = { key: 'twide', browser: browsers[0], document: 'wide', url: 'https://example.test/' };
  const wide = sequence(25000).map(i => ({
    nodeId: i + 1, role: { value: 'button' }, name: { value: 'Control ' + i },
    backendDOMNodeId: { frameId: 'root', document: 'wide', backendNodeId: i + 1 },
  }));
  wide.unshift({ nodeId: 0, role: { value: 'RootWebArea' }, childIds: wide.map(n => n.nodeId) });
  lane.frames.readAX = async () => ({ nodes: wide });
  const visible = await lane.outline(wideTab, 250);
  lane.remember(wideTab, visible);
  const visibleId = Number(visible.lines[0].id.split(':')[1]);
  assert.equal(wideTab.last.lines.size, 25000);
  assert.equal(wideTab.ids.size, 250);
  assert.equal(lane.nodeFor(wideTab, visibleId).backendNodeId, 1);
  assert.equal(lane.changes(wideTab, await lane.outline(wideTab, 250)).mode, 'unchanged');
  wide.at(-1).name.value = 'Updated control';
  const changed = lane.changes(wideTab, await lane.outline(wideTab, 250));
  assert.equal(changed.mode, 'diff');
  const hiddenId = Number(/~ \[twide:(\d+)\] button "Updated control"/.exec(changed.text)?.[1]);
  assert.equal(lane.nodeFor(wideTab, hiddenId).backendNodeId, 25000);
  assert.equal(lane.nodeFor(wideTab, visibleId).backendNodeId, 1);
  assert.equal(wideTab.ids.size, 251);
  for (const node of wide.slice(-500)) node.name.value += '!';
  const clipped = lane.changes(wideTab, await lane.outline(wideTab, 10));
  assert.match(clipped.text, /500 changed/);
  assert.match(clipped.text, /changes truncated/);
  assert.equal(wideTab.ids.size, 261);
  assert.equal(clipped.text.split('\n').length, 12);

  // A main-frame hit avoids probing subframes. A later hit uses at most
  // four waiting reads and each transport inherits the remaining budget.
  const textFrames = new BrowserFrames({ session: async () => 's0' });
  const deadlines = [];
  const textTab = { browser: { source: 'agent', cdp: { async send(method, params, sessionId, timeout) {
    deadlines.push(timeout);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/' } } };
    if (method === 'Target.getTargets') return { targetInfos: [] };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    assert.equal(method, 'Runtime.evaluate');
    return { result: { value: true } };
  } } } };
  const textResult = await textFrames.textContains(textTab, 'ready', { deadlineAt: Date.now() + 700 });
  assert.equal(textResult.result.value, true);
  assert.equal(deadlines.length, 4);
  assert.ok(deadlines.every(ms => ms > 0 && ms <= 700));
  textFrames.refresh = async () => list;
  let targetFrame = 'f0';
  active = peak = reads = 0;
  textFrames.evaluate = async (_tab, frame) => {
    reads++;
    peak = Math.max(peak, ++active);
    await yieldTurn();
    active--;
    return { result: { value: frame.id === targetFrame } };
  };
  assert.equal((await textFrames.textContains(textTab, 'ready', {})).result.value, true);
  assert.equal(reads, 1);
  targetFrame = 'f19';
  assert.equal((await textFrames.textContains(textTab, 'ready', {})).result.value, true);
  assert.equal(reads, 22);
  assert.equal(peak, 4);
  await yieldTurn();
  const slowFrame = Promise.withResolvers();
  textFrames.evaluate = async (_tab, frame) => {
    if (frame.id === 'f2') return slowFrame.promise;
    if (frame.id === 'f3') throw new Error('late frame failed');
    return { result: { value: frame.id === 'f1' } };
  };
  try {
    const hit = textFrames.textContains(textTab, 'ready', {});
    const early = await Promise.race([hit, yieldTurn().then(() => 'blocked')]);
    assert.equal(early.result?.value, true, 'a later frame held up an earlier hit');
  } finally { slowFrame.reject(new Error('late frame closed')); }
  await yieldTurn();
  textFrames.evaluate = async (_tab, frame) => {
    if (frame.id === 'f1') throw new Error('earlier frame failed');
    return { result: { value: frame.id === 'f2' } };
  };
  await assert.rejects(textFrames.textContains(textTab, 'ready', {}), /earlier frame failed/);
  let tick = 1000;
  const now = Date.now;
  try {
    Date.now = () => tick;
    const late = await pollBrowserCondition({ timeoutMs: 100 }, {}, async limited => {
      assert.equal(limited.deadlineAt, 1100);
      tick += 101;
      return 'observed';
    });
    assert.equal(late, undefined, 'a late positive reply cannot satisfy a shorter condition timeout');
    await assert.rejects(pollBrowserCondition({ timeoutMs: 500 }, { deadlineAt: tick + 10 }, async () => {
      tick += 20;
      return 'observed';
    }), /BROWSER_TIMEOUT/);
  } finally { Date.now = now; }

  // Do not dispatch the tail of the queue after an earlier read fails.
  const blocked = Promise.withResolvers();
  let dispatched = 0;
  const stopped = mapBrowserReads(sequence(1000), 4, {}, async i => {
    dispatched++;
    if (!i) throw new Error('failed first read');
    await blocked.promise;
  });
  await assert.rejects(stopped, /failed first read/);
  blocked.resolve();
  await yieldTurn();
  assert.equal(dispatched, 4);
  console.log(JSON.stringify({ passed: true, browsers: browsers.length, fields: nodes.length, extensionFields: domFields.length, debuggerPeak, frames: tree.frames, largeTree: large.nodes.length }));
} finally {
  await lane.shutdown();
}

// Optional live Chromium case. A short observation must not recycle element
// ids when the page exceeds the normal cache retention limit.
async function verifyWidePage(mode) {
  const count = 25000;
  const page = '<!doctype html><title>Wide table</title>' +
    `<button onclick="this.textContent='Done';document.querySelector('button:last-of-type').textContent='EndChanged'">Do it</button>` +
    Array.from({ length: count - 2 }, (_, index) => '<button aria-label="Item' + index + '"></button>').join('') +
    '<button>End</button>';
  const site = createServer((_, response) => {
    response.writeHead(200, { 'content-type': 'text/html;charset=utf-8' }).end(page);
  });
  const fixture = await browserFixture(mode, { WCU_COMPUTER_USE_ENABLED: '0' });
  const server = fileURLToPath(new URL('../mcp/server.mjs', import.meta.url));
  const client = new McpTestClient(process.execPath, [server], { env: fixture.env });
  async function call(action, args = {}) {
    const result = await client.call('windows_computer_use_' + action, { browserSession: 'wide-page', ...args });
    const [meta, text] = result.content;
    assert.ok(!result.isError, meta.text.slice(0, 400));
    return [JSON.parse(meta.text), text?.text];
  }
  try {
    await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
    await client.init();
    const [opened, first] = await call('set_value', {
      elementId: 'agent:new-tab', value: 'http://127.0.0.1:' + site.address().port + '/',
    });
    assert.equal(opened.truncated, true);
    const browserTab = opened.opened.id;
    const firstButton = text => text.match(/\[([^\]]+:\d+)\] button "Do it"/)?.[1];
    const elementId = firstButton(first);
    assert.ok(elementId);
    const [, again] = await call('accessibility_tree', { browserTab, maxNodes: 10 });
    assert.equal(firstButton(again), elementId);
    const [, diff] = await call('click', { browserTab, elementId });
    assert.match(diff, /button "Done"/);
    const lastId = diff.match(/\[([^\]]+:\d+)\] button "EndChanged"/)?.[1];
    assert.ok(lastId, 'a change at the far end of a wide tree must appear in the diff');
    const [located] = await call('find', { browserTab, query: 'EndChanged', controlType: 'button' });
    assert.equal(located.results[0].id, lastId);
    await call('close_window');
    console.log(JSON.stringify({ passed: true, mode, buttons: count }));
  } finally {
    site.close();
    site.closeAllConnections();
    await client.closeAsync(5000);
    await fixture.close();
  }
}

const option = process.argv.slice(2).find(arg => arg.startsWith('--chromium='));
if (option) await verifyWidePage(option.slice('--chromium='.length));
