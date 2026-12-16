import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on, once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserLane } from '../mcp/browser.mjs';
import { workspaceDirectory } from '../mcp/browser-workspaces.mjs';

function fixtureLane(root) {
  return new BrowserLane({
    env: { ...process.env, WCU_BROWSER_APP: 'chrome', WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN: '1',
      WCU_BROWSER_SIGNIN_MODE: 'all', WCU_BROWSER_ATTACH_USER: '0', WCU_BROWSER_CDP_URL: '', WCU_BROWSER_EXTENSION_PIPE: '',
      WCU_BROWSER_PROFILE: path.join(root, 'profiles'), WCU_BROWSER_DOWNLOADS: path.join(root, 'downloads') },
    controlDirectory: root, concurrency: { maxTotalTabs: 2 },
    desktop: { runTransaction() { throw new Error('Headless fixtures must never request the desktop'); } },
  });
}

const request = connectionId => ({ connectionId, principal: 'fixture-user', browserSession: 'worker' });
const open = (lane, context, url) => lane.run('set_value', { elementId: 'agent:new-tab', value: url }, context);

if (process.argv[2] === '--peer') {
  const [, , , root, origin] = process.argv;
  const lane = fixtureLane(root), context = request('peer');
  try {
    const result = await open(lane, context, origin);
    const listed = await lane.listWindows(context);
    process.send({
      id: result.meta.opened.id, text: result.text, tabs: listed.browsers.flatMap(browser => browser.tabs.map(tab => tab.id)),
      pid: [...lane.browsers.values()].find(browser => browser.kept)?.pid,
    });
    let release, pending;
    for await (const [command] of on(process, 'message')) {
      if (command === 'close') {
        release?.();
        await pending;
        break;
      }
      if (command === 'hold') {
        const target = await lane.resolveTarget('snapshot', { browserTab: result.meta.opened.id }, context);
        const barrier = Promise.withResolvers();
        release = barrier.resolve;
        pending = lane.runOnTarget(target, context, async () => {
          process.send('held');
          await barrier.promise;
        });
      } else if (command === 'release') {
        release();
        await pending;
        process.send('released');
      }
    }
    await lane.closeWorkspace(context);
  } finally {
    await lane.shutdown();
    process.disconnect();
  }
} else if (process.platform !== 'win32') {
  console.log('SKIP Windows kept-profile pipe fixture');
} else {
  const start = performance.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-kept-workspaces-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/file') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="workspace.txt"' });
      return res.end('owned CDP download');
    }
    if (req.url === '/login') res.setHeader('set-cookie', 'fixture=shared; Path=/');
    res.setHeader('content-type', 'text/html');
    res.end(`<title>Kept workspace fixture</title><h1>Kept workspace fixture</h1><p>${req.headers.cookie || 'no cookie'}</p><a href="/file">Download fixture</a>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const lane = fixtureLane(root), context = request('owner');
  let peer, peerExit;
  try {
    const result = await open(lane, context, origin + '/login');
    const ref = result.meta.opened.id;
    const browser = [...lane.browsers.values()].find(browser => browser.kept);
    peer = fork(fileURLToPath(import.meta.url), ['--peer', root, origin], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    peerExit = once(peer, 'exit');
    const [other] = await Promise.race([once(peer, 'message'), peerExit.then(([code]) => { throw new Error('profile peer exited ' + code); })]);
    assert.notEqual(other.id, ref);
    assert.equal(other.pid, browser.pid, 'processes must share a physical profile');
    assert.match(other.text, /fixture=shared/);
    assert.deepEqual(other.tabs, [other.id]);
    assert.deepEqual((await lane.listWindows(context)).browsers.flatMap(item => item.tabs.map(tab => tab.id)), [ref]);
    await assert.rejects(lane.run('snapshot', { browserTab: other.id }, context), /BROWSER_TAB_NOT_FOUND/);
    await assert.rejects(open(lane, context, origin), /BROWSER_TAB_LIMIT_REACHED/);
    const leases = await readdir(browser.kept);
    assert.ok(leases.includes('wcu-client-' + process.pid));
    assert.ok(leases.includes('wcu-client-' + peer.pid));
    peer.send('hold');
    const [held] = await once(peer, 'message');
    assert.equal(held, 'held');
    lane.workspaces.concurrency.maxInFlightBrowserCalls = 1;
    await assert.rejects(lane.run('snapshot', { browserTab: ref }, context), /BROWSER_BUSY/);
    peer.send('release');
    const [released] = await once(peer, 'message');
    assert.equal(released, 'released');
    assert.equal((await lane.run('snapshot', { browserTab: ref }, context)).meta.ok, true);
    const legacy = await lane.run('set_value', { elementId: 'new-tab', value: origin }, {});
    assert.match(legacy.text, /fixture=shared/);
    const legacyView = await lane.annotateWindows({ windows: [] });
    const legacyTabs = legacyView.browserLane.browsers.flatMap(item => item.tabs);
    assert.ok(legacyTabs.some(tab => tab.id === legacy.meta.opened.id));
    assert.ok(legacyTabs.every(tab => tab.url !== origin + '/login'));
    assert.deepEqual((await lane.listWindows(context)).browsers.flatMap(item => item.tabs.map(tab => tab.id)), [ref]);
    // The last default tab is not the last client of this profile. Named
    // workspace tabs are hidden from its listing but must stay usable.
    const closed = await lane.run('close_window', { browserTab: legacy.meta.opened.id }, {});
    assert.equal(closed.meta.closed, true);
    assert.equal((await lane.run('snapshot', { browserTab: ref }, context)).meta.ok, true);

    const link = result.text.match(/\[(t[0-9a-z]+:\d+)\].*Download fixture/)?.[1];
    assert.ok(link);
    const downloaded = await lane.run('click', { elementId: link }, context);
    const file = path.join(root, 'downloads', workspaceDirectory('owner', 'worker'), 'workspace.txt');
    assert.equal(await readFile(file, 'utf8'), 'owned CDP download');
    assert.ok(downloaded.meta.downloads?.some(item => item.file === file && item.state === 'completed'));
    lane.workspaces.concurrency.signInPolicy = 'ephemeral_context';
    const privateContext = { ...context, browserSession: 'private' };
    const privateTab = await open(lane, privateContext, origin);
    assert.match(privateTab.text, /no cookie/);
    assert.notEqual(privateTab.meta.opened.browser, result.meta.opened.browser);
    await lane.closeWorkspace(privateContext);

    peer.send('close');
    assert.deepEqual(await peerExit, [0, null]);
    assert.equal((await lane.run('snapshot', { browserTab: ref }, context)).meta.ok, true);
    const live = await readdir(browser.kept);
    assert.ok(live.includes('wcu-client-' + process.pid));
    assert.ok(!live.includes('wcu-client-' + peer.pid));
    await lane.closeWorkspace(context);
    assert.equal(await readFile(file, 'utf8'), 'owned CDP download');
    console.log(JSON.stringify({ passed: true, environment: process.platform, node: process.version,
      matrices: ['C-082', 'C-085', 'C-087', 'C-097', 'C-098'], keptControllers: 1, clients: 2, isolatedViews: true,
      durationMs: Math.round(performance.now() - start) }));
  } finally {
    if (peer?.connected) peer.send('close');
    if (peerExit) await peerExit;
    await lane.shutdown();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}
