import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane } from '../mcp/browser.mjs';
import { KeptProfileDownloads, KeptProfileViews } from '../mcp/browser-pipe.mjs';
import { BrowserProcessSlots } from '../mcp/browser-profile-lock.mjs';

const start = performance.now();
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m1-browser-resources-'));
const config = { maxInFlightBrowserCalls: 64, maxTabsPerSession: 32, maxTotalTabs: 32, maxConcurrentScreenshots: 1 };
let now = Date.now();
let desktopTransactions = 0;
let stop;
const lane = new BrowserLane({
  env: { WCU_BROWSER_DOWNLOADS: path.join(root, 'downloads'), WCU_BROWSER_PROFILE: root, WCU_BROWSER_APP: 'chrome' },
  concurrency: () => config, now: () => now, controlDirectory: root,
  stopBus: { subscribe(notify) { stop = notify; return () => { stop = undefined; }; } },
  desktop: { async runTransaction(target, mode, context, execute) {
    assert.equal(target.kind, 'desktop-browser');
    assert.equal(mode, 'write');
    assert.ok(context.signal instanceof AbortSignal);
    desktopTransactions++;
    return execute();
  } },
});
const request = (browserSession = 'fixture', extra = {}) => ({ browserSession, principal: 'fixture', connectionId: 'fixture-connection', ...extra });
const fake = { url: 'fixture://browser', key: 'bf001', source: 'agent', headless: false, namedTemporary: true, status: 'connected' };
const targets = new Map(), contexts = new Set();
let counter = 0, firstWindows = 0, nextCreate, pendingCreate, closingTarget;
fake.cdp = {
  closed: false,
  close() { this.closed = true; },
  async send(method, params = {}) {
    if (method === 'Target.createBrowserContext') {
      const browserContextId = 'context-' + (contexts.size + 1);
      contexts.add(browserContextId);
      return { browserContextId };
    }
    if (method === 'Target.createTarget') {
      const targetId = 'fixture-' + (++counter);
      targets.set(targetId, { targetId, url: params.url, type: 'page', browserContextId: params.browserContextId });
      if (params.newWindow) firstWindows++;
      if (nextCreate) {
        const blocked = nextCreate;
        nextCreate = null;
        pendingCreate.resolve();
        await blocked.promise;
      }
      return { targetId };
    }
    if (method === 'Target.getTargetInfo') return { targetInfo: targets.get(params.targetId) };
    if (method === 'Target.getTargets') return { targetInfos: [...targets.values()] };
    if (method === 'Browser.getWindowForTarget') return { windowId: [...contexts].indexOf(targets.get(params.targetId)?.browserContextId) + 1 };
    if (method === 'Target.disposeBrowserContext') {
      for (const [id, target] of targets) if (target.browserContextId === params.browserContextId) {
        targets.delete(id);
        lane.onEvent(fake, { method: 'Target.targetDestroyed', params: { targetId: id } });
      }
      contexts.delete(params.browserContextId);
      return {};
    }
    if (method === 'Target.closeTarget') {
      const close = () => {
        const success = targets.delete(params.targetId);
        lane.onEvent(fake, { method: 'Target.targetDestroyed', params });
        return { success };
      };
      if (!closingTarget) return close();
      const { requested, confirm } = closingTarget;
      closingTarget = null;
      requested.resolve();
      void confirm.promise.then(close);
      return { success: true };
    }
    return {};
  },
};
lane.browsers.set(fake.url, fake);
lane.ensureAgent = async () => fake;
lane.working = async () => {};
lane.session = async () => 'session';
lane.navigate = async (tab, url) => { tab.url = url; targets.get(tab.targetId).url = url; };
lane.settle = async () => {};
lane.outline = async () => ({ lines: [] });
const open = context => lane.run('set_value', { elementId: 'agent:new-tab', value: 'https://example.test/' }, context);

try {
  // The pipe handshake and PID probe may overlap, but both must succeed
  // before the browser becomes visible or concurrent openers may use it.
  for (const failRegistration of [false, true]) {
    const handshake = Promise.withResolvers(), registered = Promise.withResolvers();
    const calls = [];
    const cdp = {
      closed: false, listeners: new Set(), close() { this.closed = true; },
      async send(method) {
        calls.push(method);
        if (method === 'Target.setDiscoverTargets') return handshake.promise;
        if (method === 'Browser.getVersion') return { product: 'test', userAgent: 'HeadlessTest' };
        if (method === 'SystemInfo.getProcessInfo') return { processInfo: [] };
      },
    };
    const candidate = { url: 'fixture://startup', source: 'agent', cdp, registerProcess() {
      calls.push('register'); return registered.promise;
    } };
    const ready = lane.connect(candidate);
    assert.equal(lane.connect(candidate), ready);
    assert.deepEqual(calls, ['Target.setDiscoverTargets', 'register']);
    handshake.resolve({});
    await delay(0);
    assert.equal(lane.browsers.get(candidate.url).status, 'connecting');
    if (failRegistration) {
      registered.reject(new Error('registration failed'));
      await assert.rejects(ready, /registration failed/);
      assert.equal(cdp.closed, true);
      assert.equal(lane.browsers.has(candidate.url), false);
    } else {
      registered.resolve();
      assert.equal((await ready).status, 'connected');
      lane.browsers.delete(candidate.url);
      cdp.close();
    }
  }

  const workspace = request();
  const opened = await Promise.all(Array.from({ length: 32 }, () => open(workspace)));
  assert.equal(firstWindows, 1);
  assert.equal(desktopTransactions, 1);
  assert.equal(new Set(opened.map(item => item.meta.opened.id)).size, 32);
  await assert.rejects(open(workspace), /BROWSER_TAB_LIMIT_REACHED/);
  await assert.rejects(open(request('another')), /BROWSER_TAB_LIMIT_REACHED/);
  const [one, two] = await Promise.all(opened.slice(0, 2).map(result =>
    lane.resolveTarget('snapshot', { browserTab: result.meta.opened.id }, workspace)));

  // A poll interval or a saturated target queue cannot extend a short condition deadline.
  const waitArgs = { browserTab: one.browserTab, condition: 'text', query: 'ready', appear: true, timeoutMs: 60, intervalMs: 2000 };
  const originalContains = lane.frames.textContains;
  lane.frames.textContains = async () => ({ result: { value: false } });
  const timed = await lane.run('wait_for', waitArgs, request());
  assert.equal(timed.meta.verification, 'timeout');
  assert.ok(timed.meta.elapsedMs < 1000);
  const held = Promise.withResolvers(), released = Promise.withResolvers();
  const holder = lane.runOnTarget(one, request(), () => { held.resolve(); return released.promise; });
  await held.promise;
  try {
    const queued = await lane.run('wait_for', waitArgs, request('fixture', { deadlineAt: Date.now() + 1000 }));
    assert.equal(queued.meta.verification, 'timeout');
    await assert.rejects(lane.run('wait_for', { ...waitArgs, timeoutMs: 1000 }, request('fixture', { deadlineAt: Date.now() + 50 })), /BROWSER_TIMEOUT/);
  } finally { released.resolve(); await holder; }
  lane.frames.textContains = originalContains;

  // DOM and network completion, dialog, abort and tab close must all
  // unsubscribe promptly even when the configured interval is several seconds.
  const pollTab = { browser: fake, key: 'tpoll', targetId: 'poll', sessionId: 'poll-session', url: 'https://example.test/',
    requests: new Set(['xhr', 'fetch']), dialogWaiters: [], loadWaiters: [], loadSeq: 1 };
  lane.sessionsFor(fake).set(pollTab.sessionId, pollTab);
  const emit = (method, params) => lane.onEvent(fake, { sessionId: pollTab.sessionId, method, params });
  const settle = context => BrowserLane.prototype.settle.call(lane, pollTab, context);
  const settling = settle({ deadlineAt: Date.now() + 2000 });
  for (let i = 0; !pollTab.loadWaiters.length && i < 100; i++) await delay(5);
  assert.equal(pollTab.loadWaiters.length, 1);
  emit('Network.loadingFinished', { requestId: 'xhr' });
  assert.equal(pollTab.loadWaiters.length, 1);
  emit('Network.loadingFailed', { requestId: 'fetch' });
  assert.equal(pollTab.loadWaiters.length, 0);
  await settling;
  assert.equal(pollTab.dialogWaiters.length, 0);
  const abortSettle = new AbortController();
  const settlingAgain = settle({ signal: abortSettle.signal });
  abortSettle.abort();
  await assert.rejects(settlingAgain, /CANCELLED/);
  assert.equal(pollTab.dialogWaiters.length, 0);
  const pendingWait = () => lane.waitFor(pollTab, { ...waitArgs, timeoutMs: 5000 }, { deadlineAt: Date.now() + 1000 },
    () => ({ result: { value: false } }));
  const interrupted = pendingWait();
  await delay(0);
  emit('Page.javascriptDialogOpening', { type: 'alert', message: 'stop' });
  assert.equal((await interrupted).meta.verification, 'blocked');
  assert.equal(pollTab.dialogWaiters.length, 0);
  pollTab.dialog = null;
  const closingWait = pendingWait();
  await delay(0);
  lane.forgetTab(pollTab);
  await assert.rejects(closingWait, /BROWSER_TAB_CLOSED/);
  assert.equal(pollTab.dialogWaiters.length, 0);

  const admitted = Promise.withResolvers(), leave = Promise.withResolvers();
  config.maxInFlightBrowserCalls = 1;
  const inFlight = lane.runOnTarget(one, workspace, async () => { admitted.resolve(); await leave.promise; });
  await admitted.promise;
  await assert.rejects(lane.runOnTarget(two, workspace, () => assert.fail('in-flight gate')), /BROWSER_BUSY/);
  const cancelAdmission = new AbortController();
  const withdrawn = lane.runOnTarget(two, { ...workspace, signal: cancelAdmission.signal }, () => assert.fail('cancelled waiter'));
  cancelAdmission.abort();
  await assert.rejects(withdrawn, /COMPUTER_USE_CANCELLED/);
  const order = [];
  const queued = [1, 2].map(n => lane.runOnTarget(two, workspace, () => order.push(n)));
  await delay(10);
  assert.deepEqual(order, []);
  leave.resolve();
  await Promise.all([inFlight, ...queued]);
  assert.deepEqual(order, [1, 2]);
  config.maxInFlightBrowserCalls = 64;

  const read = Promise.withResolvers(), readDone = Promise.withResolvers(), sequence = [];
  const first = lane.runOnTarget(one, request('fixture', { mode: 'read' }), async () => { read.resolve(); await readDone.promise; sequence.push('read'); });
  await read.promise;
  const batch = lane.runOnTarget(one, request('fixture', { mode: 'batch' }), async ({ run }) => {
    await run('snapshot', { browserTab: one.browserTab });
    sequence.push('batch');
  });
  await assert.rejects(lane.runOnTarget(one, workspace, () => assert.fail('batch gate')), /COMPUTER_USE_BUSY/);
  readDone.resolve();
  await Promise.all([first, batch]);
  assert.deepEqual(sequence, ['read', 'batch']);

  // Waiting for a visible tab must not hold the desktop or block other tabs.
  const observing = Promise.withResolvers(), finishRead = Promise.withResolvers();
  const heldRead = lane.runOnTarget(one, request('fixture', { mode: 'read' }), async () => {
    observing.resolve();
    await finishRead.promise;
  });
  await observing.promise;
  const before = desktopTransactions;
  const nativeRequest = { native: true, mode: 'write', deadlineAt: Date.now() + 2000 };
  const writes = [1, 2].map(id => lane.runOnTarget(one, request('fixture', nativeRequest), () => id));
  const stopWaiting = new AbortController();
  const skipped = lane.runOnTarget(one, request('fixture', { ...nativeRequest, signal: stopWaiting.signal }),
    () => assert.fail('cancelled desktop operation ran'));
  await lane.runOnTarget(two, request(), () => {});
  assert.equal(desktopTransactions, before);
  stopWaiting.abort();
  await assert.rejects(skipped, { code: 'COMPUTER_USE_CANCELLED' });
  finishRead.resolve();
  await heldRead;
  assert.deepEqual(await Promise.all(writes), [1, 2]);
  assert.equal(lane.workspaces.controller(fake).inFlight, 0);

  const imageEntered = Promise.withResolvers(), imageDone = Promise.withResolvers();
  let imageCalls = 0;
  lane.captureViewport = async () => {
    imageCalls++;
    imageEntered.resolve();
    await imageDone.promise;
    return { mimeType: 'image/png' };
  };
  const blockedImage = lane.run('screenshot', { browserTab: one.browserTab }, workspace);
  await imageEntered.promise;
  const cancelled = new AbortController();
  const pendingImage = lane.run('screenshot', { browserTab: two.browserTab }, request('fixture', { signal: cancelled.signal }));
  for (let attempt = 0; !lane.workspaces.controller(fake).screenshots.waiting.length && attempt < 50; attempt++) await delay(2);
  assert.equal(lane.workspaces.controller(fake).screenshots.waiting.length, 1);
  cancelled.abort();
  await assert.rejects(pendingImage, /COMPUTER_USE_CANCELLED/);
  await assert.rejects(lane.run('screenshot', { browserTab: two.browserTab }, request('fixture', { deadlineAt: Date.now() + 40 })), /BROWSER_TIMEOUT/);
  assert.equal(imageCalls, 1);
  imageDone.resolve();
  await blockedImage;
  await lane.run('screenshot', { browserTab: two.browserTab }, workspace);
  assert.equal(imageCalls, 2);

  const stopping = Promise.withResolvers(), stopped = Promise.withResolvers();
  const active = lane.runOnTarget(one, workspace, async ({ signal }) => {
    signal.addEventListener('abort', stopped.resolve, { once: true });
    stopping.resolve();
    await stopped.promise;
  });
  await stopping.promise;
  const queuedAfterStop = lane.runOnTarget(one, workspace, () => assert.fail('stop bus gate'));
  stop();
  await assert.rejects(queuedAfterStop, /COMPUTER_USE_CANCELLED/);
  await active;
  assert.equal(await lane.runOnTarget(one, workspace, () => 'resumed'), 'resumed');

  let attachCalls = 0;
  const connecting = Promise.withResolvers(), permission = Promise.withResolvers();
  lane.userCandidate = async () => ({ key: 'bf123', url: 'ws://127.0.0.1:8123/devtools/browser/fixture', app: 'chrome' });
  lane.connect = ({ request }) => {
    attachCalls++;
    request.onConnectDispatched();
    connecting.resolve();
    return permission.promise;
  };
  const attach = context => lane.workspaces.run(context, () => lane.connectUser('bf123', lane.workspaces.request()));
  const firstAttach = attach(request('attach-a'));
  await connecting.promise;
  const secondAttach = attach(request('attach-b'));
  await delay(5);
  permission.reject(new Error('403 Browser declined the permission request'));
  const rejected = await Promise.allSettled([firstAttach, secondAttach]);
  assert.ok(rejected.every(item => item.status === 'rejected'));
  assert.equal(rejected[0].reason, rejected[1].reason);
  assert.equal(attachCalls, 1);
  lane.userCandidate = async () => null;

  await lane.closeWorkspace(workspace);
  assert.equal(targets.size, 0);
  await assert.rejects(lane.closeWorkspace(workspace), /BROWSER_SESSION_NOT_FOUND/);
  await assert.rejects(lane.closeWorkspace(request('default')), /INVALID_ARGUMENTS/);
  const workspaceWithLateReply = request('late');
  const reply = Promise.withResolvers();
  nextCreate = reply;
  pendingCreate = Promise.withResolvers();
  const cancelCreate = new AbortController();
  const abandoned = open(request('late', { signal: cancelCreate.signal }));
  await pendingCreate.promise;
  cancelCreate.abort();
  await assert.rejects(abandoned, /COMPUTER_USE_CANCELLED/);
  assert.equal((await lane.listWindows(workspaceWithLateReply)).browsers.flatMap(browser => browser.tabs).length, 0);
  assert.equal(targets.size, 1, 'the test must still have an unacknowledged target');
  const requested = Promise.withResolvers(), confirm = Promise.withResolvers();
  closingTarget = { requested, confirm };
  reply.resolve();
  await requested.promise;
  config.maxTabsPerSession = 1;
  await assert.rejects(open(workspaceWithLateReply), /BROWSER_TAB_LIMIT_REACHED/);
  assert.equal(targets.size, 1, 'an accepted close does not confirm that the target is gone');
  confirm.resolve();
  for (let attempt = 0; (targets.size || lane.unpublished.size) && attempt < 50; attempt++) await delay(5);
  assert.equal(targets.size, 0);
  assert.equal(lane.unpublished.size, 0);
  const recovered = await open(workspaceWithLateReply);
  assert.ok(recovered.meta.opened.id);
  now += 601000;
  await lane.workspaces.sweep();
  assert.equal(targets.size, 0);
  await assert.rejects(lane.closeWorkspace(workspaceWithLateReply), /BROWSER_SESSION_NOT_FOUND/);

  // A closed tab does not imply that the browser finished its download.
  config.maxBrowserSessions = 1;
  const downloading = request('download');
  await open(downloading);
  const [downloadTab] = lane.tabsFor(fake).values();
  downloadTab.mainFrameId = 'download-frame';
  lane.onEvent(fake, { method: 'Browser.downloadWillBegin', params: {
    guid: 'unfinished', frameId: 'download-frame', suggestedFilename: 'fixture.txt',
  } });
  await fake.cdp.send('Target.closeTarget', { targetId: downloadTab.targetId });
  assert.equal(lane.workspaces.workspace(downloading, false).tabs.size, 0);
  const cancelWait = new AbortController();
  const waits = [];
  const onBrowserResourceWait = () => { waits.push('begin'); return () => waits.push('end'); };
  const waitingForSpace = open(request('cancelled', { signal: cancelWait.signal, onBrowserResourceWait }));
  await delay(10);
  assert.deepEqual(waits, ['begin']);
  cancelWait.abort();
  await assert.rejects(waitingForSpace, /COMPUTER_USE_CANCELLED/);
  assert.deepEqual(waits, ['begin', 'end']);
  await assert.rejects(open(request('expired', { deadlineAt: Date.now() + 50,
    onBrowserResourceWait() { throw new Error('display unavailable'); } })), /BROWSER_TIMEOUT/);
  const afterDownload = open(request('after-download', { onBrowserResourceWait }));
  await delay(10);
  assert.equal(targets.size, 0);
  assert.equal(lane.workspaces.workspace(downloading, false).abort.signal.aborted, false);
  lane.onEvent(fake, { method: 'Browser.downloadProgress', params: { guid: 'unfinished', state: 'completed' } });
  assert.ok((await afterDownload).meta.opened.id);
  assert.deepEqual(waits, ['begin', 'end', 'begin', 'end']);
  assert.equal(lane.workspaces.workspace(downloading, false), undefined);
  assert.equal(targets.size, 1);
  await lane.closeWorkspace(request('after-download'));
  delete config.maxBrowserSessions;

  const navigate = lane.navigate;
  lane.navigate = async (tab, url) => {
    lane.onEvent(fake, { method: 'Target.targetInfoChanged', params: { targetInfo: targets.get(tab.targetId) } });
    tab.navigatingTo = url;
  };
  const slow = await open(request('slow-navigation'));
  assert.equal(slow.meta.stillLoading, true);
  assert.equal(slow.meta.opened.url, 'about:blank');
  await lane.closeWorkspace(request('slow-navigation'));
  lane.navigate = navigate;

  // Repeated disconnects must not pin old browser generations in a long-lived session.
  const owners = ['first-owner', 'second-owner'].map(name => lane.workspaces.workspace(request(name)));
  const oldBrowser = { ...fake, dedicatedWorkspace: true, namedBindings: new Set(),
    cdp: { ...fake.cdp }, url: 'fixture://restarted' };
  const nextBrowser = { ...oldBrowser, namedBindings: new Set(), cdp: { ...fake.cdp } };
  lane.browsers.set(nextBrowser.url, nextBrowser);
  for (const owner of owners) {
    await lane.workspaceBinding(oldBrowser, owner).ready;
    await lane.workspaceBinding(nextBrowser, owner).ready;
  }
  oldBrowser.cdp.closed = true;
  lane.evictDeadBrowser(oldBrowser, { provenDead: true, reason: 'old browser exited' });
  assert.equal(oldBrowser.namedBindings.size, 0);
  assert.equal(nextBrowser.namedBindings.size, owners.length);
  assert.equal(lane.browsers.get(nextBrowser.url), nextBrowser);
  for (const owner of owners) {
    assert.deepEqual([...owner.bindings.keys()], [nextBrowser]);
    await lane.workspaces.close(owner);
  }
  lane.browsers.delete(nextBrowser.url);

  // A verified launcher timestamp avoids the owner probe, never the
  // browser child probe. A mismatched PID falls back to an OS lookup.
  for (const pid of [process.pid, process.pid + 1]) {
    const probes = [];
    const pool = new BrowserProcessSlots({
      directory: path.join(root, 'broker-owner'), namespace: 'win32',
      brokerProcess: { pid, pidNs: 'win:00112233-4455-6677-8899-aabbccddeeff', processStarted: '133000000000000123' },
      identify: async (id, namespace) => { probes.push(id); return { pid: id, namespace, started: 'measured' }; },
    });
    const [reserved, owner] = await Promise.all([pool.reserve(1), pool.ownerIdentity()]);
    assert.deepEqual(owner, await pool.ownerIdentity());
    await reserved.register(1234);
    assert.deepEqual(probes, pid === process.pid ? [1234] : [process.pid, 1234]);
    const slotDir = path.join(pool.directory, pool.slotDirectories()[0]);
    const marker = JSON.parse(await readFile(path.join(slotDir, (await readdir(slotDir))[0]), 'utf8'));
    assert.equal(marker.owner.started, pid === process.pid ? '637911232000000123' : 'measured');
    assert.deepEqual(marker.owner, owner);
    assert.equal(marker.child.started, 'measured');
    reserved.release();
  }

  {
    let attempts = 0;
    const pool = new BrowserProcessSlots({
      directory: path.join(root, 'owner-retry'), namespace: 'fixture',
      identify: async (pid, namespace) => {
        if (++attempts === 1) throw new Error('transient failure');
        if (attempts === 2) return undefined;
        return { pid, namespace, started: 'retried' };
      },
    });
    await assert.rejects(pool.reserve(1), /transient failure/);
    await assert.rejects(pool.reserve(1), /BROWSER_BUSY/);
    const slot = await pool.reserve(1);
    assert.equal((await pool.ownerIdentity()).started, 'retried');
    assert.equal(attempts, 3);
    slot.release();
  }

  // A free slot must not wait for expensive process probes. At capacity,
  // concurrent launches share the scan but must claim separate generations.
  {
    const counts = new Map(), live = new Set([process.pid, 61, 62, 63, 64]);
    const probes = Promise.withResolvers();
    let scanning = false, active = 0, peak = 0;
    const pool = new BrowserProcessSlots({
      directory: path.join(root, 'parallel-slots'), namespace: 'fixture',
      async identify(pid, namespace) {
        counts.set(pid, (counts.get(pid) ?? 0) + 1);
        if (scanning) {
          peak = Math.max(peak, ++active);
          await probes.promise;
          active--;
        }
        return live.has(pid) ? { pid, namespace, started: 'start-' + pid } : null;
      },
    });
    const claims = [];
    for (const pid of [61, 62, 63, 64]) {
      const claim = await pool.reserve(4);
      await claim.register(pid);
      claims.push(claim);
    }
    assert.equal(counts.get(process.pid), 1);
    assert.deepEqual([61, 62, 63, 64].map(pid => counts.get(pid)), [1, 1, 1, 1]);
    live.delete(62);
    scanning = true;
    counts.clear();
    const pending = Promise.allSettled(Array.from({ length: 8 }, () => pool.reserve(4)));
    await delay(0);
    probes.resolve();
    const results = await pending;
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    for (const r of results) if (r.status === 'rejected') assert.equal(r.reason.code, 'BROWSER_BUSY');
    assert.ok(peak > 0 && peak <= 2, 'process probes must be bounded even during a burst');
    for (const calls of counts.values()) assert.equal(calls, 1);
    for (const claim of claims) claim.release();
    assert.equal(pool.slotDirectories().length, 1, 'late cleanup released a successor');
    results.find(r => r.status === 'fulfilled').value.release();
    assert.equal(pool.slotDirectories().length, 0);
  }

  // A late identity check cannot re-create an old marker in a reused slot.
  {
    const late = Promise.withResolvers();
    const pool = new BrowserProcessSlots({ directory: path.join(root, 'late-register'), namespace: 'fixture',
      identify: async (pid, namespace) => pid === process.pid ? { pid, namespace, started: 'owner' } : late.promise });
    const lost = await pool.reserve(1);
    const registering = lost.register(57);
    lost.release();
    const live = await pool.reserve(1);
    late.resolve({ pid: 57, namespace: 'fixture', started: 'old' });
    await assert.rejects(registering, /BROWSER_BUSY/);
    live.release();
    assert.equal(pool.slotDirectories().length, 0);
  }

  const processRoot = path.join(root, 'slots');
  const identities = new Map([[process.pid, 'parent'], [43, 'child']]);
  const identify = async (pid, namespace) => identities.has(pid) ? { pid, namespace, started: identities.get(pid) } : null;
  const slots = new BrowserProcessSlots({ directory: processRoot, namespace: 'fixture', identify });
  const slot = await slots.reserve(1);
  await slot.register(43);
  await assert.rejects(slots.reserve(1), /BROWSER_BUSY/);
  const foreign = new BrowserProcessSlots({ directory: processRoot, namespace: 'other', identify });
  await assert.rejects(foreign.reserve(1), /BROWSER_BUSY/);
  const replacement = new BrowserProcessSlots({ directory: processRoot, namespace: 'fixture', identify });
  identities.set(process.pid, 'reused');
  identities.delete(43);
  const reused = await replacement.reserve(1);
  reused.release();

  const profile = path.join(root, 'crashed-profile');
  await replacement.reserve(1, profile);
  const slotDirectory = path.join(processRoot, 'browser-slot-0');
  const [marker] = await readdir(slotDirectory);
  const stale = new Date(Date.now() - 40000);
  await utimes(path.join(slotDirectory, marker), stale, stale);
  identities.set(process.pid, 'new-process');
  let profileLive = true;
  const intentRecovery = new BrowserProcessSlots({ directory: processRoot, namespace: 'fixture', identify,
    profileAlive: async candidate => candidate === profile ? profileLive : undefined });
  await assert.rejects(intentRecovery.reserve(1), /BROWSER_BUSY/);
  profileLive = false;
  (await intentRecovery.reserve(1)).release();

  const views = new KeptProfileViews(), owner = { workspace: {} }, outsider = { workspace: {} }, legacy = {};
  views.note({ targetId: 'legacy', type: 'page' });
  views.note({ targetId: 'private', type: 'page', url: 'about:blank#wcu-create-nonce' });
  const pendingTarget = views.reserve(owner, 1, 1);
  views.note({ targetId: 'old-view-new-target', type: 'page', url: 'about:blank' });
  assert.equal(views.visible(legacy, 'old-view-new-target'), false);
  views.legacyTargets.add('old-view-new-target');
  assert.equal(views.visible(legacy, 'old-view-new-target'), true);
  assert.equal(views.visible(owner, 'old-view-new-target'), false);
  pendingTarget('private');
  assert.equal(views.visible(owner, 'private'), true);
  assert.equal(views.visible(outsider, 'private'), false);
  assert.equal(views.visible(legacy, 'private'), false);
  assert.equal(views.visible(legacy, 'legacy'), true);
  assert.equal(views.reserve(outsider, 1, 1), null);
  views.note({ targetId: 'popup', type: 'page', openerId: 'private' });
  assert.equal(views.visible(owner, 'popup'), true);
  assert.equal(views.visible(legacy, 'popup'), false);

  const destination = path.join(root, 'download-owner');
  const stage = path.join(root, 'stage'), defaultDirectory = path.join(root, 'default-downloads');
  const commands = [], events = [];
  const client = { workspace: { downloads: destination } };
  const manager = new KeptProfileDownloads({ stage, defaultDirectory,
    send: async (method, params) => { commands.push({ method, ...params }); },
    notify: (owner, method, params) => events.push({ owner, method, ...params }) });
  await manager.registration(client, true);
  await mkdir(destination);
  await writeFile(path.join(destination, 'report.txt'), 'keep');
  manager.begin({ guid: 'safe-guid', frameId: 'oopif', suggestedFilename: '../report.txt' });
  await writeFile(path.join(stage, 'safe-guid'), 'new');
  manager.progress({ guid: 'safe-guid', state: 'completed', receivedBytes: 3 });
  manager.registerFrame('oopif', { client, document: 'frame-document' });
  assert.equal(await readFile(path.join(destination, 'report.txt'), 'utf8'), 'keep');
  assert.equal(await readFile(path.join(destination, 'report (1).txt'), 'utf8'), 'new');
  assert.equal(events.at(-1).filePath, path.join(destination, 'report (1).txt'));
  await manager.cancelClient(client);
  assert.deepEqual(commands.map(item => item.behavior), ['allowAndName', 'allow']);

  await mkdir(stage, { recursive: true });
  await writeFile(path.join(stage, 'recovery-guid'), 'complete');
  await writeFile(path.join(stage, 'recovery-guid.json'), JSON.stringify({
    guid: 'recovery-guid', state: 'completed', mode: 'staged', filename: 'download-recovery-guid', originalDirectory: defaultDirectory,
  }));
  const recoveredDownloads = new KeptProfileDownloads({ stage, defaultDirectory, send: async () => {}, notify() {} });
  recoveredDownloads.recover();
  assert.equal(await readFile(path.join(defaultDirectory, 'download-recovery-guid'), 'utf8'), 'complete');
  assert.deepEqual(await readdir(stage), []);

  const retired = { url: 'fixture://kept', kept: root, cdp: { closed: false, close() { this.closed = true; } } };
  lane.browsers.set(retired.url, retired);
  lane.applySignInPolicy({ signIn: true, signInMode: 'allowlist', signInMatch: 'exact', signInSites: ['example.test'] });
  assert.equal(retired.policyRetired, true);
  assert.equal(retired.cdp.closed, true);
  assert.equal(fake.cdp.closed, false);
  assert.deepEqual(lane.signInSites, ['example.test']);

  console.log(JSON.stringify({ passed: true, environment: process.platform, node: process.version,
    matrices: ['C-017', 'C-020', 'C-022', 'C-082', 'C-084', 'C-085', 'C-087', 'C-091', 'C-094', 'C-097', 'C-102', 'C-112'],
    firstWindowContenders: 32, firstWindows: 1, quotaCancellation: true, lateCreation: true, durableDownloads: true,
    durationMs: Math.round(performance.now() - start) }));
} finally {
  await lane.shutdown();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
