import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { setConfigValue } from '../../mcp/config.mjs';
import { withSite } from './fixture-site.mjs';
import { element, withClient } from './tools-client.mjs';

// Use the guide as input. Substitute only the local fixture, the task name
// and the browser's live opened.id. Every advertised step must still work.
const guide = await readFile(new URL('../../docs/wiki/clients/README.md', import.meta.url), 'utf8');
const examples = [...guide.matchAll(/```json\r?\n([\s\S]+?)\r?\n```/g)].map(m => JSON.parse(m[1]));
const sample = examples.find(calls => Array.isArray(calls) && calls[0]?.name === 'set_value');
assert.deepEqual(sample?.map(t => t.name), ['set_value', 'accessibility_tree', 'close_window']);
assert.ok(sample.every(step => step.arguments.browserSession === 'report-1'));
assert.equal(sample[0].arguments.elementId, 'agent:new-tab');
assert.equal(sample[0].arguments.value, 'https://example.org/');
assert.ok(sample.slice(1).every(step => step.arguments.browserTab === 'TAB_FROM_OPEN'));

async function form({ tools, call, reject, tabs }, site, name) {
  const guideCall = (index, replacements) => {
    const step = sample[index];
    return call(step.name, null, { ...step.arguments, browserSession: name, ...replacements });
  };
  const names = new Set(tools.map(t => t.name));
  for (const tool of ['list_windows', 'set_value', 'accessibility_tree', 'click', 'close_window', 'batch']) {
    assert.ok(names.has(tool), tool + ' missing from tools/list');
  }
  assert.match(tools.find(t => t.name === 'batch').description, /only operation inside experience/);
  assert.deepEqual(await tabs(name), []);
  const tab = (await guideCall(0, { value: site.url + '/form/' + name })).meta.opened.id;
  assert.ok(tab);
  assert.deepEqual(await tabs(name), [tab]);
  const read = async () => {
    const result = await guideCall(1, { browserTab: tab });
    assert.equal(result.images, 0);
    return result.page;
  };
  const page = await read();
  const input = element(page, /textbox "Test entry"/);
  await reject(/INVALID_ARGUMENTS/, 'set_value', name, { elementId: input, value: 42 });
  const value = 'verified-' + name;
  await call('set_value', name, { elementId: input, value });
  const filled = await read();
  assert.ok(filled.includes(value), filled);
  const commit = element(filled, /button "Commit"/);
  await call('click', name, { elementId: commit });
  const result = await read();
  assert.ok(result.includes('Saved ' + value), result);
  // An uncertain response must be resolved by reading, never by retrying
  // a non-idempotent action. A disabled button cannot submit a second time.
  assert.match(result, /Commit.*disabled/i);
  for (let i = 0; i < 50 && !site.submissions.has(name + '/'); i++) await delay(20);
  assert.equal(site.submissions.get(name + '/'), 1);
  for (const args of [{ experience: { operation: 'list' } }, { testCase: { operation: 'list' } }]) {
    assert.equal((await call('batch', name, args)).meta.ok, true);
  }
  await guideCall(2, { browserTab: tab });
  assert.deepEqual(await tabs(name), []);
  return { guideSteps: sample.length, textOnly: true, submissions: site.submissions.get(name + '/'), closed: true };
}

async function switchBrowser(site) {
  let file;
  return withClient({ prepare({ env }) {
    // Exercise live file settings, not the fixture's fixed Chrome override.
    delete env.WCU_BROWSER_APP;
    file = env.WCU_CONFIG_FILE;
    setConfigValue(file, 'browser.app', 'chrome');
  } }, async ({ call, open, reject }) => {
    const session = 'switch';
    const health = async () => (await call('health', null)).meta.browserLane;
    const select = async app => {
      setConfigValue(file, 'browser.app', app);
      const end = Date.now() + 6000;
      let state;
      do {
        await delay(100);
        state = await health();
      } while (state.resolvedApp !== app && Date.now() < end);
      assert.equal(state.app, app);
      assert.equal(state.resolvedApp, app);
      return state.agentBrowser;
    };
    const url = site.url + '/form/switch';
    const checkTab = async (id, name) => {
      const { browsers } = (await call('list_windows', session)).meta.browserLane;
      const owner = browsers.find(b => b.tabs.some(tab => tab.id === id));
      assert.match(owner?.name, name);
    };
    const initial = await health();
    assert.equal(initial.resolvedApp, 'chrome');
    const chrome = initial.agentBrowser && await open(session, url);
    const edge = await select('edge');
    if (edge) {
      assert.match(edge, /msedge\.exe$/i);
      await checkTab(await open(session, url), /Microsoft Edge/);
    } else {
      await reject(/Microsoft Edge.*could not be found/, 'set_value', session, { elementId: 'agent:new-tab', value: url });
    }
    if (chrome) {
      await checkTab(chrome, /Google Chrome/);
      await select('chrome');
      await checkTab(await open(session, url), /Google Chrome/);
    }
    return { switched: Boolean(chrome && edge), missingEdge: !edge };
  });
}

const results = await withSite(async site => {
  const checks = [];
  if (process.platform === 'win32') checks.push(await switchBrowser(site));
  for (const transport of ['stdio', 'http']) {
    checks.push(await withClient({ transport, config: { learning: { mode: 'auto' } } }, agent => form(agent, site, 'form-' + transport)));
  }
  checks.push(await withClient({ config: { tools: { preset: 'lite' } } }, async ({ tools, reject }) => {
    assert.ok(!tools.some(t => t.name === 'double_click'));
    await reject(/TOOL_DISABLED_IN_SETTINGS|TOOL_NOT_ENABLED/, 'double_click', 'restricted', { browserTab: 'tab', x: 1, y: 2 });
    return { restricted: true };
  }));
  checks.push(await withClient({ config: { learning: { mode: 'off' } } }, async ({ tools, instructions }) => {
    const batch = tools.find(t => t.name === 'batch');
    assert.ok(batch.inputSchema.properties.testCase);
    assert.equal(batch.inputSchema.properties.experience, undefined);
    assert.doesNotMatch(batch.description, /experience/);
    assert.doesNotMatch(instructions, /experience[.](operation|recent)/);
    return { learningDisabled: true };
  }));
  return checks;
});
console.log(JSON.stringify({ passed: true, results }));
