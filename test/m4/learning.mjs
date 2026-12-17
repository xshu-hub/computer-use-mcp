import assert from 'node:assert/strict';
import { withSite } from './fixture-site.mjs';
import { element, withClient } from './tools-client.mjs';
import { flowName, saveForm } from './saved-form.mjs';
import { appForUrl, readApp, readTraces, saveNote } from '../../mcp/experience.mjs';

const rule = '先核对 Test entry 的回显，看到 Saved 后不要再次提交。';
const report = await withSite(async site => {
  const url = site.url + '/form/learn';
  const options = {
    config: { learning: { mode: 'explicit', requireExplicitIntent: true }, llm: { provider: 'off' } },
    prepare: ({ env }) => saveForm(env, url),
  };
  const result = await withClient(options, async ({ open, call }) => {
    const session = 'lesson', browserTab = await open(session, url);
    const experience = async input => (await call('batch', session, { browserTab, experience: input })).meta;
    assert.deepEqual((await experience({ operation: 'list' })).notes, []);
    const observe = async () => (await call('accessibility_tree', session, { browserTab })).page;
    await call('set_value', session, { elementId: element(await observe(), /textbox "Test entry"/), value: 'one-time-alpha' });
    assert.match(await observe(), /one-time-alpha/);
    assert.deepEqual((await experience({ operation: 'list' })).notes, [], 'no implicit note in explicit mode');
    // The user now asks “学一下”. Untrusted tools cannot grant trace access.
    const recent = await experience({ operation: 'recent' });
    assert.equal(recent.reason, 'LEARNING_INTENT_REQUIRED');
    assert.deepEqual(recent.actions, []);
    const saved = await Promise.all(Array.from({ length: 4 }, () => experience({ operation: 'save', note: rule, kind: 'do' })));
    assert.equal(new Set(saved.map(item => item.saved)).size, 1);
    assert.equal(saved.filter(item => !item.existed).length, 1);
    await call('close_window', session);
    return { explicitOnly: true, duplicateSaves: 3 };
  }, async ({ open, call, reject }) => {
    const session = 'next', browserTab = await open(session, url);
    for (const operation of ['list', 'recent']) {
      await reject(/INVALID_EXPERIENCE/, 'batch', session, { browserTab, experience: { operation, kind: 'do' } });
    }
    const { meta } = await call('batch', session, { browserTab, experience: { operation: 'list' } });
    assert.deepEqual(meta.notes.map(item => item.note), [rule]);
    assert.doesNotMatch(JSON.stringify(meta), /one-time-alpha/);
    const flow = async testCase => (await call('batch', session, { testCase })).meta;
    const list = await flow({ operation: 'list' });
    assert.ok(JSON.stringify(list).includes(flowName));
    const definition = await flow({ operation: 'show', name: flowName });
    assert.ok(JSON.stringify(definition).includes('entry'));
    const testCase = { operation: 'run', name: flowName };
    await reject(/trusted valuesRef/, 'batch', session, { browserTab, testCase: { ...testCase, values: { entry: 'one-time-alpha' } } });
    const batch = await call('batch', session, { browserTab, testCase });
    assert.equal(batch.meta.ok, true);
    const read = async () => (await call('accessibility_tree', session, { browserTab })).page;
    await call('set_value', session, { elementId: element(await read(), /textbox "Test entry"/), value: 'new-value' });
    const filled = await read();
    assert.match(filled, /new-value/);
    await call('click', session, { elementId: element(filled, /button "Commit"/) });
    assert.match(await read(), /Saved new-value/);
    const mismatch = await open(session, site.url + '/form/unrelated');
    await reject(/WORKFLOW_PAGE_DRIFT|TEST_CASE_TARGET_CHANGED|WORKFLOW_ROUTE_MISMATCH|WORKFLOW_WAIT_TIMEOUT/, 'batch', session, { browserTab: mismatch, testCase });
    assert.doesNotMatch((await call('accessibility_tree', session, { browserTab: mismatch })).page, /new-value/);
    await call('close_window', session);
    return { originalTextRecalled: true, matchingReplay: true, mismatchedRouteRejected: true };
  });
  assert.equal(site.submissions.get('learn/'), 1);
  assert.equal(site.submissions.size, 1);
  return result;
});
// Real browser evidence must survive workspace cleanup and a server restart.
const auto = await withSite(async site => {
  let env;
  const app = appForUrl(site.url + '/form/1');
  const options = {
    config: { learning: { mode: 'auto' }, llm: { provider: 'off' } },
    prepare: async options => {
      env = options.env;
      await saveNote(app, { text: rule, source: 'auto', route: app.route }, env);
    },
  };
  return withClient(options, async ({ open, call }) => {
    for (const session of ['checked', 'unverified']) {
      const browserTab = await open(session, site.url + '/form/2');
      const observe = () => call('accessibility_tree', session, { browserTab });
      const first = await observe();
      assert.deepEqual(first.meta.experience.notes, [rule]);
      const id = first.meta.experience.ids[0];
      const used = await call('batch', session, { browserTab, experience: { operation: 'use', id } });
      assert.equal(used.meta.used, id);
      await call('set_value', session, { browserTab, elementId: element(first.page, /textbox "Test entry"/), value: 'private-fixture' });
      await call('click', session, { browserTab, elementId: element((await observe()).page, /button "Commit"/) });
      if (session === 'checked') {
        const result = await call('batch', session, { browserTab, steps: [
          { action: 'expect', arguments: { target: { controlType: 'heading', text: 'Saved private-fixture' }, count: 1 } },
        ] });
        assert.equal(result.meta.ok, true);
      }
      await call('close_window', session);
    }
  }, async ({ open, call }) => {
    const traces = await readTraces(env);
    assert.deepEqual(traces.map(tr => tr.outcome).sort(), ['done', 'unknown']);
    assert.ok(traces.every(tr => tr.steps[0].tool === 'navigate' && tr.steps[1].tool === 'set_value'));
    assert.doesNotMatch(JSON.stringify(traces), /private-fixture/);
    const [note] = (await readApp(app.key, env)).notes;
    assert.deepEqual([note.shown, note.wins, note.losses], [2, 1, 0]);
    const session = 'other-page', browserTab = await open(session, site.url + '/returns/3');
    assert.equal((await call('accessibility_tree', session, { browserTab })).meta.experience, undefined);
    await call('close_window', session);
    return { outcomeChecked: true, pageScoped: true };
  });
});
const tabs = await withSite(async site => {
  let env, id;
  const app = appForUrl(site.url + '/form/1?tenant=a');
  return withClient({
    config: { learning: { mode: 'auto' }, llm: { provider: 'off' } },
    prepare: async options => {
      env = options.env;
      for (const text of ['Check the tracking number.', rule]) {
        id = (await saveNote(app, { text, source: 'auto', route: app.route }, env)).note.id;
      }
    },
  }, async ({ open, call, reject }) => {
    const session = 'parallel';
    const observe = browserTab => call('accessibility_tree', session, { browserTab });
    const use = browserTab => ({ browserTab, experience: { operation: 'use', id } });
    const first = await open(session, site.url + '/form/1?tenant=a');
    const second = await open(session, site.url + '/form/2?tenant=a');
    const other = await open(session, site.url + '/form/2?tenant=b');
    const library = await call('batch', session, { experience: { operation: 'list' } });
    assert.deepEqual(library.meta.apps, [], 'tenant notes require a matching target');
    assert.equal((await observe(other)).meta.experience, undefined);
    const observed = (await observe(first)).meta;
    assert.equal(observed.browserSession, session);
    assert.equal(observed.experience.ids.length, 2);
    await reject(/NOTE_NOT_SHOWN_OR_CHANGED/, 'batch', session, use(second));
    await reject(/NOTE_NOT_SHOWN_OR_CHANGED/, 'batch', session, use(other));
    assert.equal((await observe(second)).meta.experience.ids.length, 2);
    for (const tab of [first, first, second]) assert.equal((await call('batch', session, use(tab))).meta.used, id);
    const check = (browserTab, text) => call('batch', session, { browserTab, steps: [
      { action: 'expect', arguments: { target: { controlType: 'button', text }, count: 1, timeoutMs: 200 } },
    ] });
    assert.equal((await check(first, 'Commit')).meta.ok, true);
    await assert.rejects(check(second, 'Absent'), /BATCH_EXPECTATION_FAILED/);
    await call('close_window', session);
  }, async () => {
    const [passive, active] = (await readApp(app.key, env)).notes;
    const stats = note => [note.shown, note.used, note.wins, note.losses];
    assert.deepEqual(stats(passive), [2, 0, 0, 0]);
    assert.deepEqual(stats(active), [2, 2, 1, 1]);
    assert.deepEqual((await readTraces(env)).map(t => t.outcome).sort(), ['done', 'failed', 'unknown']);
    return { independentlyScored: true };
  });
});
console.log(JSON.stringify({ ...report, submissions: 1, auto, tabs }));
