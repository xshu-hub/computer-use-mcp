import assert from 'node:assert/strict';
import { withSite } from './fixture-site.mjs';
import { element, withClient } from './tools-client.mjs';
import { flowName, saveForm } from './saved-form.mjs';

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
console.log(JSON.stringify({ ...report, submissions: 1 }));
