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
      await saveNote(app, { text: rule, source: 'auto' }, env);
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
    return { outcomeChecked: true };
  });
});
console.log(JSON.stringify({ ...report, submissions: 1, auto }));
