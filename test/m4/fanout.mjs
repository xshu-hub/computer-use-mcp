import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withSite } from './fixture-site.mjs';
import { element, withClient } from './tools-client.mjs';

async function until(check, label, timeout = 5000) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > timeout) throw new Error('Timed out waiting for ' + label);
    await delay(20);
  }
}

async function round({ call, tabs, open, reject }, site, count) {
  const names = Array.from({ length: count }, (_, index) => 'task-' + count + '-' + index);
  const barrier = site.barrier(names);
  const opened = await Promise.all(names.map(name => open(name, barrier.url(name))));
  assert.equal(new Set(opened).size, count);
  const measured = barrier.measure();
  assert.deepEqual(measured, { tasks: count, distinct: count, peak: count, timeout: false, pending: 0 });
  const entries = await Promise.all(names.map(async (name, i) => {
    const browserTab = opened[i];
    assert.deepEqual(await tabs(name), [browserTab]);
    const { page } = await call('snapshot', name, { browserTab });
    assert.ok(page.includes('Marker ' + name), page);
    assert.match(page, /Received no-cookie/);
    const input = element(page, /textbox "Test entry"/);
    await call('set_value', name, { elementId: input, value: 'answer-' + name });
    const read = async () => (await call('accessibility_tree', name, { browserTab })).page;
    const filled = await read();
    await call('click', name, { elementId: element(filled, /button "Commit"/) });
    const saved = await read();
    assert.ok(saved.includes('Saved answer-' + name + ' workspace=' + name), saved);
    await until(() => site.submissions.has(barrier.id + '/' + name), 'one submission');
    assert.equal(site.submissions.get(barrier.id + '/' + name), 1);
    return { name, browserTab, input, read };
  }));
  if (count > 1) {
    const [first, other] = entries;
    await reject(/BROWSER_SESSION_MISMATCH/, 'snapshot', other.name, { browserTab: first.browserTab });
    await reject(/BROWSER_SESSION_MISMATCH/, 'element_info', other.name, { elementId: first.input });
  }
  if (count < 8) await Promise.all(entries.map(e => call('close_window', e.name)));
  return { measured: { ...measured, mismatches: 0 }, entries, id: barrier.id };
}

async function downloadsFor(entries, call, root, id) {
  const files = await Promise.all(entries.map(async ({ name, read }) => {
    const { meta } = await call('click', name, { elementId: element(await read(), /Download fixture/) });
    const file = meta.downloads?.find(item => item.state === 'completed')?.file;
    assert.ok(file, JSON.stringify(meta));
    assert.match(path.relative(root, file), /^workspace-[a-f0-9]+[\\/]fixture\.txt$/);
    assert.equal(await readFile(file, 'utf8'), id + '/' + name);
    return path.dirname(file);
  }));
  assert.equal(new Set(files).size, entries.length, 'Downloads must have distinct workspace directories');
}

async function sameTab(agent, site, entry) {
  const { name, browserTab, read } = entry;
  const group = site.barrier(['first', 'second']);
  const go = slug => agent.call('set_value', name, { elementId: browserTab + ':address', value: group.url(slug) });
  const first = go('first');
  await until(() => group.waiting.has('first'), 'first navigation');
  const second = agent.pending('set_value', name, { elementId: browserTab + ':address', value: group.url('second') });
  // Another task on this connection can make progress while both are pending.
  await agent.tabs('task-8-7');
  await delay(300);
  assert.equal(site.visits.has(group.id + '/second'), false);
  group.release();
  const [, queued] = await Promise.all([first, second.promise]);
  if (queued.isError) {
    // Commands admitted against the previous document are rejected after
    // navigation. Observe the new document before intentionally continuing.
    assert.match(queued.content[0].text, /WORKFLOW_DOCUMENT_CHANGED/);
    assert.equal(site.visits.has(group.id + '/second'), false);
    assert.match(await read(), /Marker first/);
    await go('second');
  }
  assert.match(await read(), /Marker second/);
  assert.ok(site.visits.has(group.id + '/second'));
  assert.equal(group.peak, 1);
  assert.equal(group.timeout, false);
  return group.peak;
}

async function disconnectedBatch(agent, site, { name }, peer) {
  // A disconnected fetch alone cannot prove server-side cancellation. Check
  // a later write against a control batch on an identical disposable page.
  for (const disconnect of [false, true]) {
    const key = disconnect ? 'batch/cut' : 'batch/control';
    const browserTab = await agent.open(name, site.url + '/form/' + key);
    const read = async () => (await agent.call('accessibility_tree', name, { browserTab })).page;
    const page = await read();
    const pending = agent.pending('batch', name, { browserTab, steps: [
      { action: 'click', arguments: { elementId: element(page, /button "Commit"/) } },
      { action: 'wait', arguments: { milliseconds: 2500 } },
      { action: 'set_value', arguments: { elementId: element(page, /textbox "Test entry"/), value: 'after-wait' } },
    ] });
    await until(() => site.submissions.has(key), 'batch entered the test page');
    if (disconnect) {
      const aborted = assert.rejects(pending.promise, { name: 'AbortError' });
      pending.cancel();
      await aborted;
      const otherInput = element(await peer.read(), /textbox "Test entry"/);
      await agent.call('set_value', peer.name, { elementId: otherInput, value: 'still-active' });
      assert.match(await peer.read(), /still-active/);
      await delay(3000);
      assert.doesNotMatch(await read(), /after-wait/);
    } else {
      const result = await pending.promise;
      assert.ok(!result.isError, result.content[0].text);
      assert.equal(JSON.parse(result.content[0].text).completed, 3);
      assert.match(await read(), /after-wait/);
    }
    assert.equal(site.submissions.get(key), 1);
    await agent.call('close_window', name, { browserTab });
  }
}

async function localCancel(agent, site, [first, second]) {
  const group = site.barrier(['held', 'never']);
  const pending = agent.pending('set_value', first.name, {
    elementId: first.browserTab + ':address', value: group.url('held'),
  });
  try {
    await until(() => group.waiting.has('held'), 'in-flight navigation');
    await pending.cancel();
    const cancelled = await Promise.race([pending.promise, delay(5000, null, { ref: false })]);
    assert.ok(cancelled?.isError, 'The cancelled request must finish before the page is released');
    assert.match(cancelled.content[0].text, /CANCELLED/);
    const page = await second.read();
    const input = element(page, /textbox "Test entry"/);
    await agent.call('set_value', second.name, { elementId: input, value: 'still-active' });
    assert.match(await second.read(), /still-active/);
  } finally { group.release(); }
}

const exercise = transport => withSite(async site => {
  // Negative control uses the very same endpoint with sequential requests.
  const serial = site.barrier(['one', 'two'], 350);
  for (const marker of serial.names) {
    const response = await fetch(serial.url(marker), { signal: AbortSignal.timeout(5000) });
    assert.ok(response.ok);
    await response.text();
  }
  assert.equal(serial.peak, 1);
  assert.equal(serial.timeout, true);

  if (transport === 'stdio') {
    await withClient({ transport }, async agent => {
      const names = Array.from({ length: 16 }, (_, i) => 'default-limit-' + i);
      const barrier = site.barrier(names);
      const ids = await Promise.all(names.map(name => agent.open(name, barrier.url(name))));
      assert.equal(new Set(ids).size, names.length);
      assert.deepEqual(barrier.measure(), { tasks: 16, distinct: 16, peak: 16, timeout: false, pending: 0 });
      const typo = ids[0].slice(0, 9) + '834' + ids[0].slice(9);
      await agent.reject(/BROWSER_TAB_NOT_FOUND|INVALID_ARGUMENTS/, 'snapshot', null, { browserTab: typo });
      await Promise.all(names.map(name => agent.call('close_window', name)));
      console.error('Verified default session capacity ' + JSON.stringify(barrier.measure()));
    });
  }

  // Keep the historical quota explicit so a higher default cannot mask leaks.
  const ephemeral = await withClient({ transport, config: { concurrency: { maxBrowserSessions: 8 } } }, async (agent, { downloads }) => {
    const rounds = [];
    let last;
    for (const count of [1, 4, 8]) {
      last = await round(agent, site, count);
      rounds.push(last.measured);
      console.error('Verified ' + transport + ' concurrency ' + JSON.stringify(last.measured));
    }
    const { entries, id } = last;
    await downloadsFor(entries.slice(0, 2), agent.call, downloads, id);
    const sameTabPeak = await sameTab(agent, site, entries[2]);
    if (transport === 'http-modern') await disconnectedBatch(agent, site, entries[3], entries[4]);
    else await localCancel(agent, site, entries.slice(3, 5));
    const [first, other] = entries;
    await agent.reject(/BROWSER_SESSION_LIMIT_REACHED/, 'set_value', 'ninth', {
      elementId: 'agent:new-tab', value: site.url + '/check/overflow/blocked',
    });
    assert.equal(site.visits.has('overflow/blocked'), false);
    const waiting = agent.open('ninth', site.url + '/check/overflow/accepted');
    await delay(100);
    assert.equal(site.visits.has('overflow/accepted'), false);
    await agent.call('close_window', first.name, { browserTab: first.browserTab });
    const ninth = await waiting;
    assert.deepEqual(await agent.tabs('ninth'), [ninth]);
    assert.equal(site.visits.get('overflow/accepted'), 1);
    assert.equal(site.visits.has('overflow/blocked'), false);
    await agent.call('close_window', 'ninth');
    assert.deepEqual(await agent.tabs(first.name), []);
    assert.ok((await other.read()).includes('Saved answer-' + other.name));
    const replacement = await agent.open(first.name, site.url + '/fresh/replacement');
    assert.notEqual(replacement, first.browserTab);
    await agent.reject(/BROWSER_TAB_NOT_FOUND|BROWSER_SESSION_MISMATCH/, 'snapshot', first.name, { browserTab: first.browserTab });
    await agent.reject(/BROWSER_TAB_NOT_FOUND|BROWSER_SESSION_MISMATCH|STALE/, 'element_info', first.name, { elementId: first.input });
    await Promise.all(entries.map(e => agent.call('close_window', e.name, { browserTab: e === first ? replacement : e.browserTab })));
    await Promise.all(entries.map(async e => assert.deepEqual(await agent.tabs(e.name), [])));
    // Model-free reproduction of OpenCode closing tabs but not workspaces.
    const next = entries.map((_, index) => 'subagent-' + index);
    const barrier = site.barrier(next);
    const ids = await Promise.all(next.map(name => agent.open(name, barrier.url(name))));
    assert.equal(new Set(ids).size, next.length);
    assert.equal(barrier.peak, next.length);
    await Promise.all(next.map(name => agent.call('close_window', name)));
    const unnamed = await agent.open(null, site.url + '/default/unnamed');
    const named = await agent.open('via-meta', site.url + '/meta/named', true);
    assert.deepEqual(await agent.tabs(null), [unnamed]);
    assert.deepEqual(await agent.tabs('via-meta', true), [named]);
    assert.deepEqual(await agent.tabs('via-meta'), [named]);
    await agent.call('close_window', null, { browserTab: unnamed });
    await agent.call('close_window', 'via-meta');
    assert.deepEqual(await agent.tabs(null), []);
    return { rounds, sameTabPeak, cancelled: 1, isolatedDownloads: 2, limitRejected: true,
      slotReused: true, tabOnlyReclaims: next.length, oldReferencesRejected: true, remainingTabs: 0 };
  });
  const kept = await withClient({ transport, keep: true }, async ({ open, call, tabs }) => {
    const a = await open('keeper', site.url + '/login/kept/one');
    const b = await open('reader', site.url + '/read/kept/two');
    assert.deepEqual(await tabs('keeper'), [a]);
    assert.deepEqual(await tabs('reader'), [b]);
    const read = async () => (await call('accessibility_tree', 'reader', { browserTab: b })).page;
    assert.match(await read(), /Received workspace=one/);
    await call('close_window', 'keeper');
    assert.match(await read(), /Marker two/);
    await call('close_window', 'reader');
    return { shareTabs: true, cookieShared: true, isolatedViews: true };
  });
  return { serial: serial.measure(), ephemeral, kept };
});
// HTTP reuses a single initialized MCP session. Concurrent requests can use
// separate TCP connections. Each transport gets its own site and barriers.
if (process.argv.includes('--modern-http')) {
  // Server discovery and the paired client identify this application session.
  // The optional modern SDK never uses the legacy MCP session header.
  const modern = await exercise('http-modern');
  console.log(JSON.stringify({ passed: true, modern }));
} else {
  const stdio = await exercise('stdio');
  const http = await exercise('http');
  console.log(JSON.stringify({ passed: true, ...stdio, http }));
}
