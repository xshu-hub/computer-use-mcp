// Real Firefox only. No desktop input, user browser endpoint or persistent profile.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane } from '../../mcp/browser.mjs';
import { BidiBrowserLane, discoverGecko, launchGecko, MIN_CONCURRENT_GECKO_MAJOR } from '../../mcp/browser-bidi.mjs';
import { withSite } from '../m4/fixture-site.mjs';

const context = browserSession => ({ connectionId: 'live-bidi', principal: 'local-fixture', browserSession });
const open = (lane, url, ctx) => lane.run('set_value', { elementId: 'new-tab', value: url }, ctx);
const navigate = (lane, tab, url, ctx) => lane.run('set_value', { elementId: tab + ':address', value: url }, ctx);
const observe = (lane, tab, ctx) => lane.run('snapshot', { browserTab: tab }, ctx);
async function modern(env, site) {
  const events = [];
  const trace = (kind, data) => {
    if (kind === 'send' && data.method.startsWith('input.')) {
      events.push({ method: data.method, id: data.id, context: data.params.context });
    } else if (kind === 'receive' && data.id !== undefined) {
      const sent = events.find(item => item.id === data.id);
      if (sent) sent.ack = data.type;
    }
  };
  const lane = new BrowserLane({ env, desktop: { runTransaction() { throw Error('Unexpected desktop transaction'); } },
    controlDirectory: path.join(env.WCU_DATA_DIR, 'control'), bidiOptions: { trace } });
  let owned;
  try {
    const a = context('alpha'), b = context('beta');
    const [left, right] = await Promise.all([open(lane, site.url + '/test/alpha', a), open(lane, site.url + '/test/beta', b)]);
    const [ta, tb] = [left.meta.opened.id, right.meta.opened.id];
    const [ua, ub] = [left.meta.opened.userContext, right.meta.opened.userContext];
    const backend = await lane.bidiBackend();
    owned = backend.owned;
    assert.ok(owned && backend.capabilities.perTabConcurrency);
    assert.ok(ua && ub && ua !== ub && ua !== 'default' && ub !== 'default');
    const contexts = async () => (await backend.connection.send('browser.getUserContexts')).userContexts.map(item => item.userContext);
    const initial = await contexts();
    assert.ok(initial.includes(ua) && initial.includes(ub));
    const barrier = site.barrier(['alpha', 'beta']);
    const [pageA, pageB] = await Promise.all([
      navigate(lane, ta, barrier.url('alpha'), a), navigate(lane, tb, barrier.url('beta'), b),
    ]);
    assert.match(pageA.text, /Marker alpha/);
    assert.match(pageB.text, /Marker beta/);
    assert.deepEqual(barrier.measure(), { tasks: 2, distinct: 2, peak: 2, timeout: false, pending: 0 });
    const [cookieA, cookieB] = await Promise.all([
      navigate(lane, ta, site.url + '/verify/alpha', a), navigate(lane, tb, site.url + '/verify/beta', b),
    ]);
    assert.match(cookieA.text, /Received workspace=alpha/);
    assert.match(cookieB.text, /Received workspace=beta/);
    await Promise.all([[ta, a], [tb, b]].map(([browserTab, ctx]) =>
      lane.run('keypress', { browserTab, keys: ['Tab'] }, ctx)));
    assert.deepEqual(events.map(e => e.method), ['input.performActions', 'input.releaseActions', 'input.performActions', 'input.releaseActions']);
    assert.ok(events.every(item => item.ack === 'success'));
    assert.ok(events[0].context === events[1].context && events[2].context === events[3].context && events[0].context !== events[2].context);

    const hold = site.barrier(['cancel', 'never']);
    const abort = new AbortController();
    const pending = navigate(lane, ta, hold.url('cancel'), { ...a, signal: abort.signal });
    pending.catch(() => {});
    try {
      const start = Date.now();
      while (!hold.arrivals.has('cancel') && Date.now() - start < 6000) await delay(20);
      assert.equal(hold.waiting.size, 1);
      abort.abort();
      await assert.rejects(pending, /COMPUTER_USE_CANCELLED/);
      assert.match((await observe(lane, tb, b)).text, /Marker beta/);
      assert.equal(hold.timeout, false);
    } finally { hold.release(); }
    await lane.closeWorkspace(a);
    const active = await contexts();
    assert.ok(!active.includes(ua) && active.includes(ub));
    assert.match((await observe(lane, tb, b)).text, /Marker beta/);
    assert.match((await navigate(lane, tb, site.url + '/after/recovered', b)).text, /Marker recovered/);
    await lane.closeWorkspace(b);
    assert.ok(!(await contexts()).includes(ub));
    return { version: backend.capabilities.browserVersion, ...barrier.measure(), releasedContexts: 2,
      acknowledgedInputPairs: 2, isolatedCookies: true, peerSurvivedCancellation: true };
  } finally {
    await lane.shutdown();
    if (owned) assert.ok(owned.exited && !existsSync(owned.profile), 'owned Firefox or profile was not released');
  }
}

async function legacy(executable, root, site) {
  // A test-owned old browser supplies the external endpoint. The external
  // client must not preempt another session or kill the process on exit.
  const owned = await launchGecko({ executable: executable.path, root, headless: true });
  const env = { WCU_BROWSER_BIDI_URL: owned.endpoint };
  const lane = new BidiBrowserLane({ env }), other = new BidiBrowserLane({ env });
  try {
    await lane.ensure();
    const caps = lane.capabilities;
    assert.ok(caps.majorVersion > 0 && caps.majorVersion < MIN_CONCURRENT_GECKO_MAJOR);
    assert.equal(caps.perTabConcurrency, false);
    assert.equal(caps.serialScope.pageOps, 'session');
    assert.equal(caps.processFallbackAvailable, false);
    assert.ok(['legacy_gecko_version', 'external_endpoint_no_process_fallback'].every(d => caps.degradations.includes(d)));
    const left = await open(lane, site.url + '/test/one');
    const right = await open(lane, site.url + '/test/two');
    const barrier = site.barrier(['one', 'two'], 1300);
    const pages = await Promise.all([navigate(lane, left.meta.opened.id, barrier.url('one')),
      navigate(lane, right.meta.opened.id, barrier.url('two'))]);
    assert.match(pages[0].text, /Marker one/);
    assert.match(pages[1].text, /Marker two/);
    assert.equal(barrier.timeout, true);
    assert.equal(barrier.peak, 1);
    await assert.rejects(other.ensure(), /Maximum number of active sessions|already.*session|session.*already/i);
    assert.match((await lane.run('tree', { browserTab: right.meta.opened.id })).text, /Marker two/);
    await lane.shutdown();
    assert.ok(!owned.exited);
    await other.ensure();
    assert.ok([...other.tabs.values()].some(tab => tab.url === barrier.url('two')));
    return { version: caps.browserVersion, peak: barrier.peak, externalSurvived: true, reconnected: true,
      concurrentSessionRejected: true, degradation: caps.serialScope.pageOps };
  } finally {
    await lane.shutdown();
    await other.shutdown();
    await owned.stop();
  }
}

export async function runLiveBidi() {
  assert.equal(process.env.WCU_RUN_LIVE_DESKTOP, '1', 'Live Firefox is opt-in');
  const exe = await discoverGecko(process.env);
  assert.ok(exe, 'WCU_BROWSER_EXE must point to a real current Firefox executable');
  const root = await mkdtemp(path.join(tmpdir(), 'wcu-live-bidi-'));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU|DSH)_/i.test(key))),
    WCU_DATA_DIR: root, WCU_BROWSER_PROFILE: path.join(root, 'profiles'), WCU_BROWSER_APP: 'firefox',
    WCU_BROWSER_EXE: exe.path, WCU_BROWSER_SIGNIN: '0', WCU_BROWSER_HEADLESS: '1' };
  try {
    return await withSite(async site => {
      const current = await modern(env, site);
      const oldPath = process.env.WCU_TEST_LEGACY_FIREFOX;
      assert.ok(oldPath, 'WCU_TEST_LEGACY_FIREFOX must point to an isolated pre-128 Firefox with WebDriver BiDi');
      const old = await discoverGecko({ WCU_BROWSER_EXE: oldPath });
      assert.ok(old && old.path !== exe.path && Number.parseInt(old.version, 10) < MIN_CONCURRENT_GECKO_MAJOR);
      return { current, legacy: await legacy(old, root, site) };
    });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); }
}
