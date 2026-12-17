import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane, isBrowserCall } from '../mcp/browser.mjs';
import { browserStopError, checkBrowserRequest } from '../mcp/browser-target-queue.mjs';
import { prepareApprovalCheck } from '../mcp/policy.mjs';
import { createScopedStateStore } from '../mcp/scoped-state.mjs';

const started = performance.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m1-workspaces-'));
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').searchParams.get('name');
  res.setHeader('content-type', 'text/html');
  if (name) res.setHeader('set-cookie', `workspace=${name}; Path=/`);
  res.end(`<title>Workspace fixture</title><h1>Workspace fixture</h1><button>Fixture button</button><p>${req.headers.cookie ?? 'no cookie'}</p>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const state = createScopedStateStore();
const lane = new BrowserLane({
  env: { ...process.env, WCU_BROWSER_APP: process.env.WCU_TEST_CHROMIUM_APP || 'chrome',
    WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN: '0', WCU_BROWSER_CDP_URL: '',
    WCU_BROWSER_EXTENSION_PIPE: '', WCU_BROWSER_ATTACH_USER: '0',
    WCU_USER_TABS_FILE: path.join(root, 'user-tabs.json'),
    WCU_BROWSER_PROFILE: path.join(root, 'profiles'), WCU_BROWSER_DOWNLOADS: path.join(root, 'downloads') },
  controlDirectory: root,
  onWorkspaceClosed: ({ connectionId, name, principal }) => state.closeWorkspace(connectionId, name, principal),
  desktop: { runTransaction() { throw new Error('Headless fixtures must never request the desktop'); } },
});
const context = (browserSession, extra = {}) => ({ connectionId: 'fixture-a', principal: 'test-user', browserSession, ...extra });
const open = (request, address = url, elementId = 'agent:new-tab') => lane.run('set_value', { elementId, value: address }, request);
let overlap = 0;
try {
  assert.equal(isBrowserCall({ elementId: 'agent:new-tab' }), true);
  const workspaces = Array.from({ length: 8 }, (_, index) => context('worker-' + index));
  const opened = await Promise.all(workspaces.map((request, index) => open(request, url + '?name=' + index, index % 2 ? 'new-tab' : 'agent:new-tab')));
  const targets = await Promise.all(opened.map((result, index) =>
    lane.resolveTarget('snapshot', { browserTab: result.meta.opened.id }, workspaces[index])));
  assert.equal(new Set(opened.map(result => result.meta.opened.browser)).size, 1);
  assert.equal(new Set(targets.map(target => target.browserTab)).size, 8);
  assert.ok(lane.agentChild.spawnargs.includes('--disable-component-extensions-with-background-pages'));
  const contextIds = targets.map((target, i) =>
    lane.workspaces.physicalTarget(target, lane.workspaces.workspace(workspaces[i], false)).browserContextId);
  assert.ok(contextIds.every(Boolean));
  assert.equal(new Set(contextIds).size, 8, 'Each temporary workspace needs an isolated browser context');

  let barrier = Promise.withResolvers(), active = 0;
  for (let round = 0; round < 20; round++) {
    barrier = Promise.withResolvers();
    await Promise.all(targets.map((target, index) => lane.runOnTarget(target, workspaces[index], async ({ run }) => {
      active++;
      overlap = Math.max(overlap, active);
      if (active >= 4) barrier.resolve();
      try {
        await Promise.race([barrier.promise, delay(5000, null, { ref: false }).then(() => { throw new Error('four independent tabs did not enter the barrier'); })]);
        const result = await run('snapshot', { browserTab: target.browserTab, maxNodes: 16 });
        assert.match(result.text, /Fixture button/);
      } finally { active--; }
    })));
  }

  const ref = targets[0].browserTab;
  const element = opened[0].text.match(/\[(t[0-9a-z]+:\d+)\].*Fixture button/)?.[1];
  assert.ok(element);
  await assert.rejects(lane.run('snapshot', { browserTab: ref }, workspaces[1]), /BROWSER_SESSION_MISMATCH/);
  await assert.rejects(lane.resolveTarget('snapshot', { browserTab: ref }, context('a-workspace-that-was-never-created')), /BROWSER_SESSION_MISMATCH/);
  await assert.rejects(lane.run('snapshot', { browserTab: ref }, context('worker-0', { connectionId: 'another' })), /BROWSER_TAB_NOT_FOUND/);
  await assert.rejects(lane.run('element_info', { elementId: element }, context('worker-0', { principal: 'another' })), /BROWSER_ELEMENT_STALE/);
  const listed = await lane.listWindows(workspaces[0]);
  assert.deepEqual(listed.browsers.flatMap(browser => browser.tabs.map(tab => tab.id)), [ref]);
  await assert.rejects(open(context('worker-0', { connectionId: 'another' }), url, listed.browsers[0].newTab), /BROWSER_TAB_NOT_FOUND/);
  // Publish stop between endpoint discovery and reading tab metadata. A
  // listing stays visible across a stop, but ordinary calls and individually
  // cancelled listings must still stop immediately.
  const discover = lane.discover;
  const abortListing = new AbortController();
  let stopDuringList = true;
  lane.discover = async function (...args) {
    const browsers = await discover.apply(this, args);
    if (stopDuringList) lane.workspaces.cancelActive(undefined, browserStopError());
    else abortListing.abort();
    return browsers;
  };
  try {
    const actionStarted = Promise.withResolvers();
    const action = lane.workspaces.run(workspaces[0], async call => {
      actionStarted.resolve();
      await Promise.race([
        new Promise(resolve => call.signal.addEventListener('abort', resolve, { once: true })),
        delay(3000, null, { ref: false }),
      ]);
      checkBrowserRequest(call);
    });
    const stopped = assert.rejects(action, { code: 'COMPUTER_USE_STOPPED_BY_USER' });
    await actionStarted.promise;
    const duringStop = await lane.listWindows(workspaces[0]);
    assert.deepEqual(duringStop.browsers.flatMap(browser => browser.tabs.map(tab => tab.id)), [ref]);
    await stopped;
    stopDuringList = false;
    await assert.rejects(lane.listWindows({ ...workspaces[0], signal: abortListing.signal }),
      { code: 'COMPUTER_USE_CANCELLED' });
  } finally {
    lane.discover = discover;
  }
  const image = await lane.run('screenshot', { browserTab: ref, maxWidth: 320 }, workspaces[0]);
  assert.equal(image.screenshot.width, 320);
  assert.equal(image.screenshot.mimeType, 'image/png');
  assert.ok(Buffer.from(image.screenshot.base64, 'base64').subarray(1, 4).equals(Buffer.from('PNG')));

  for (const [index, target] of targets.entries()) {
    const result = await lane.run('set_value', { elementId: target.browserTab + ':address', value: url }, workspaces[index]);
    assert.match(result.text, new RegExp(`workspace=${index}\\b`));
  }

  // Exercise registry classification and approval reuse
  // against real Chromium tabs presented as existing configured/personal targets.
  for (const [index, source] of [[6, 'configured'], [7, 'user']]) {
    const request = workspaces[index], target = targets[index];
    const workspace = lane.workspaces.workspace(request, false);
    const tab = lane.workspaces.physicalTarget(target, workspace);
    const previousSource = tab.browser.source;
    tab.browser.source = source;
    tab.opened = false;
    try {
      lane.syncUserTabs();
      const args = { browserTab: target.browserTab, maxNodes: 8 };
      const decision = () => prepareApprovalCheck('snapshot', args, lane.env).decision.kind;
      assert.equal(decision(), 'ask', source);
      await assert.rejects(lane.run('snapshot', args, request), /WCU_APPROVAL_REQUIRED/);
      const approvalGrants = { userTabs: new Set([target.browserTab]) };
      assert.equal((await lane.run('snapshot', args, { ...request, approvalGrants })).meta.ok, true);
      assert.equal(decision(), 'allow', source);
      assert.equal((await lane.run('snapshot', args, request)).meta.ok, true);
    } finally {
      tab.opened = true;
      tab.browser.source = previousSource;
      lane.syncUserTabs();
    }
  }

  const sharedContext = context('worker-1');
  const shared = lane.shareTab(targets[0], workspaces[0], sharedContext);
  assert.notEqual(shared.browserTab, ref);
  const arrivals = [];
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = lane.runOnTarget(targets[0], workspaces[0], async () => {
    arrivals.push(1); entered.resolve(); await release.promise; arrivals.push(2);
  });
  await entered.promise;
  const queued = lane.runOnTarget(shared, sharedContext, () => { arrivals.push(3); });
  await delay(30);
  assert.deepEqual(arrivals, [1]);
  release.resolve();
  await Promise.all([first, queued]);
  assert.deepEqual(arrivals, [1, 2, 3]);

  await state.recordCall(workspaces[0], { tool: 'click', ok: true }, { learningMode: 'auto', appendToChannel: false });
  assert.equal(state.readRecent(workspaces[0], { learningMode: 'auto' }).count, 1);
  await lane.closeWorkspace(workspaces[0]);
  const survivor = lane.workspaces.physicalTarget(targets[1], lane.workspaces.workspace(workspaces[1], false));
  const { browserContextIds } = await survivor.browser.cdp.send('Target.getBrowserContexts');
  assert.ok(!browserContextIds.includes(contextIds[0]), 'The closed context must be released');
  assert.ok(contextIds.slice(1).every(id => browserContextIds.includes(id)), 'Other contexts must survive');
  assert.equal(state.readRecent(workspaces[0], { learningMode: 'auto' }).count, 0);
  await assert.rejects(lane.run('snapshot', { browserTab: ref }, workspaces[0]), /BROWSER_TAB_NOT_FOUND/);
  await assert.rejects(lane.run('snapshot', { browserTab: shared.browserTab }, sharedContext), /BROWSER_TAB_NOT_FOUND/);
  assert.equal((await lane.run('snapshot', { browserTab: targets[1].browserTab }, workspaces[1])).meta.ok, true);
  console.log(JSON.stringify({ passed: true, environment: process.platform, node: process.version,
    matrices: ['C-002', 'C-004', 'C-006', 'C-016', 'C-020', 'C-022', 'C-081', 'C-085', 'C-087', 'C-091', 'C-094', 'C-112'],
    workspaces: workspaces.length, rounds: 20, maximumOverlap: overlap, durationMs: Math.round(performance.now() - started) }));
} finally {
  await lane.shutdown();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
