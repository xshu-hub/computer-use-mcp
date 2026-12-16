// Deterministic host integration example. These workers run fixed local form
// tasks, without a model. Only the host owns the MCP connection and assigns
// workspace names. This is an IPC routing test, not a sandbox for foreign code.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { withSite } from '../fixture-site.mjs';
import { element, withClient } from '../tools-client.mjs';

async function formTask(marker, url) {
  // Every worker deliberately uses the same sequence of local request IDs.
  let sequence = 0;
  async function invoke(tool, args) {
    const id = ++sequence;
    const reply = once(process, 'message');
    process.send({ id, tool, args });
    const [answer] = await reply;
    assert.equal(answer.id, id);
    if (answer.refused) throw new Error(answer.refused);
    if (answer.exit) return null;
    const [head, ...text] = answer.result.content;
    assert.ok(!answer.result.isError, head.text);
    return { meta: JSON.parse(head.text), page: text.map(item => item.text).join('\n') };
  }
  await assert.rejects(invoke('set_value', { browserSession: 'other' }), /workspace/);
  await assert.rejects(invoke('close_window', {}), /tool/);
  const opened = await invoke('set_value', { elementId: 'agent:new-tab', value: url });
  if (!opened) return;
  const browserTab = opened.meta.opened.id;
  const read = async () => (await invoke('accessibility_tree', { browserTab })).page;
  const page = await read();
  assert.ok(page.includes('Marker ' + marker));
  assert.match(page, /Received no-cookie/);
  const value = 'result-' + marker;
  await invoke('set_value', { elementId: element(page, /textbox "Test entry"/), value });
  await invoke('click', { elementId: element(await read(), /button "Commit"/) });
  assert.ok((await read()).includes('Saved ' + value + ' workspace=' + marker));
  process.send({ completed: marker, browserTab });
}

async function until(check, description) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for ' + description);
}

async function runWorker(agent, group, marker, interrupt) {
  const child = fork(import.meta.filename, ['--task', marker, group.url(marker)], {
    silent: true, windowsHide: true, timeout: 60000, execArgv: [],
    env: { SystemRoot: process.env.SystemRoot, TMP: process.env.TMP, TEMP: process.env.TEMP },
  });
  const closed = once(child, 'close');
  child.stdin.end();
  child.stdout.resume();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const workspace = 'worker-' + marker;
  const allowed = new Set(['set_value', 'accessibility_tree', 'click']);
  let request, completed, cancelled = false, next = 1, refused = 0;
  // The IPC channel identifies the task. Never forward the local ID to MCP
  // or let the worker choose a workspace. Cancel only this channel's request.
  child.once('disconnect', () => {
    if (request) { cancelled = true; request.cancel(); }
  });
  async function leaveWhileBusy(id) {
    // Both navigations must be in flight before asking this worker to exit.
    await until(() => group.waiting.size === 2, 'both active workers');
    child.send({ id, exit: true });
  }
  try {
    for await (const [message] of on(child, 'message', { close: ['disconnect', 'close'] })) {
      const { completed: result, browserTab, id, tool, args } = message;
      if (result) {
        assert.equal(result, marker);
        assert.ok(browserTab && !completed);
        completed = browserTab;
        continue;
      }
      assert.equal(id, next++);
      if (!allowed.has(tool) || Object.hasOwn(args, 'browserSession')) {
        refused++;
        child.send({ id, refused: !allowed.has(tool) ? 'Disabled tool' : 'Host assigns workspace' });
        continue;
      }
      request = agent.pending(tool, workspace, args);
      const [reply] = await Promise.all([request.promise, interrupt && leaveWhileBusy(id)]);
      request = null;
      if (interrupt) {
        assert.ok(cancelled && reply.isError);
        assert.match(reply.content[0].text, /CANCELLED/);
        assert.equal(group.released, false);
        group.release();
      } else child.send({ id, result: reply });
    }
    const [code] = await closed;
    assert.equal(code, 0, stderr);
    assert.equal(refused, 2);
    assert.equal(cancelled, interrupt);
    assert.equal(Boolean(completed), !interrupt);
    if (completed) assert.deepEqual(await agent.tabs(workspace), [completed]);
    return { marker, completed, cancelled, refused };
  } finally {
    if (child.connected) child.kill();
    if (interrupt) group.release();
    await closed;
    await request?.promise.catch(() => {});
    await agent.call('close_window', workspace);
  }
}

async function round(site, agent, count, interrupt = false) {
  const markers = Array.from({ length: count }, (_, i) => 'job-' + count + '-' + i);
  // An unclaimed slot holds both pages until the first worker has left.
  const group = site.barrier(interrupt ? [...markers, 'unclaimed'] : markers);
  const settled = await Promise.allSettled(markers.map((marker, i) =>
    runWorker(agent, group, marker, interrupt && i === 0)));
  for (const task of settled) if (task.status === 'rejected') throw task.reason;
  const results = settled.map(item => item.value);
  const { distinct, peak, timeout, pending } = group.measure();
  assert.deepEqual([distinct, peak, timeout, pending], [count, count, false, 0]);
  const completed = results.filter(task => task.completed);
  assert.equal(new Set(completed.map(task => task.completed)).size, count - Number(interrupt));
  for (const { marker, cancelled } of results) {
    const key = group.id + '/' + marker;
    if (!cancelled) await until(() => site.submissions.has(key), 'submission from ' + marker);
    assert.equal(site.submissions.get(key) ?? 0, cancelled ? 0 : 1);
  }
  return { workers: count, peak, completed: completed.length, cancelled: count - completed.length,
    refusedByHost: results.reduce((sum, task) => sum + task.refused, 0), timeout, pending };
}

if (process.argv[2] === '--task') {
  try { await formTask(...process.argv.slice(3)); }
  finally { process.disconnect(); }
} else {
  const report = await withSite(site => withClient({}, async agent => ({
    rounds: [await round(site, agent, 4), await round(site, agent, 8)],
    disconnect: await round(site, agent, 2, true),
  })));
  assert.equal(report.connections, 1);
  assert.equal(report.calls, 106);
  console.log(JSON.stringify({ ...report, passed: true }));
}
