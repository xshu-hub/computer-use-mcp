import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { withSite } from './fixture-site.mjs';
import { element, packageRoot, withClient } from './tools-client.mjs';

const pkg = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
assert(!pkg.files.some(file => file.startsWith('skills/')));

// Relative links in shipped guides must still resolve without the checkout.
const docs = new Map();
for (const file of pkg.files.filter(file => file.endsWith('.md'))) {
  const source = await readFile(path.join(packageRoot, file), 'utf8');
  docs.set(file, source);
  for (const [, href] of source.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(href)) continue;
    const target = path.posix.join(path.posix.dirname(file), href.split('#')[0]);
    // Source guides and screenshots linked from the READMEs are checked by
    // check-docs. The packaged guides must be usable on their own.
    if (/^README(?:\.en)?\.md$/.test(file) && /^(assets|docs)\//.test(target)) continue;
    assert.ok(pkg.files.includes(target), file + ' links to an unpackaged file: ' + href);
  }
}

function jsonExamples(source) {
  return [...source.matchAll(/```json\r?\n([\s\S]+?)\r?\n```/g)].flatMap(m => JSON.parse(m[1]));
}
const wiki = docs.get('docs/wiki/mcp-tools.md');
const wikiCalls = jsonExamples(wiki).map(value => value.name ? value : { name: 'batch', arguments: value });
assert.match(wiki, /taskListMode=auto/);
assert.match(wiki, /taskListMode=plan/);
assert.equal(wikiCalls[0].arguments.elementId, 'agent:new-tab');
assert.ok(wikiCalls[0].arguments.browserSession);
assert.equal(wikiCalls[0].arguments.browserSession, wikiCalls[1].arguments.browserSession);
assert.ok(wikiCalls.some(call => call.arguments.experience));
assert.ok(wikiCalls.some(call => call.arguments.testCase));

// Only validate schema features used by the examples, then execute the
// browser examples against the real server with IDs from live observations.
function check(schema, value, key) {
  if (schema.enum) assert.ok(schema.enum.includes(value), 'unknown choice ' + key);
  if (schema.type === 'object') {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), key);
    for (const field of schema.required ?? []) assert.ok(Object.hasOwn(value, field), key + '.' + field);
    for (const [field, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties ?? {}, field)) {
        assert.equal(schema.additionalProperties, true, 'unknown field ' + key + '.' + field);
        continue;
      }
      check(schema.properties[field], item, key + '.' + field);
    }
  } else if (schema.type === 'array') {
    assert.ok(Array.isArray(value), key);
    if (schema.minItems) assert.ok(value.length >= schema.minItems);
    if (schema.maxItems) assert.ok(value.length <= schema.maxItems);
    for (const item of value) check(schema.items, item, key);
  } else if (schema.type === 'integer') {
    assert.ok(Number.isInteger(value), key);
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum);
  } else {
    assert.equal(typeof value, schema.type, key);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern));
    if (schema.minLength) assert.ok(value.length >= schema.minLength);
    if (schema.maxLength) assert.ok(value.length <= schema.maxLength);
  }
}

const validated = await withClient({ config: { computerUseEnabled: true, learning: { mode: 'auto' } } }, async ({ tools, instructions }) => {
  assert.equal(tools.length, 28);
  assert.equal(tools.filter(t => t.inputSchema.properties.browserSession).length, 22);
  assert.match(instructions, /browserSession/);
  assert.match(instructions, /agent:new-tab/);
  assert.match(instructions, /without Resources or Prompts/);
  assert.match(instructions, /experience\.operation=recent/);
  assert.match(tools.find(t => t.name === 'batch').description, /only operation inside experience/);
  for (const { name, arguments: args } of wikiCalls) {
    const definition = tools.find(tool => tool.name === name);
    assert.ok(definition, name);
    check(definition.inputSchema, args, name);
    for (const step of args.steps ?? []) {
      assert.ok(!Object.hasOwn(step.arguments, 'browserSession'));
      // expect and target are batch-only fields, absent from standalone tools.
      if (step.action === 'expect' || step.arguments.target) {
        assert.ok(args.browserTab && step.arguments.target);
        assert.ok(step.arguments.target.text || step.arguments.target.rowText);
        if (step.action === 'expect') {
          assert.ok(step.arguments.count === undefined || Number.isInteger(step.arguments.count));
          continue;
        }
        assert.ok(tools.some(tool => tool.name === step.action));
        continue;
      }
      const nested = tools.find(tool => tool.name === step.action);
      assert.ok(nested, step.action);
      check(nested.inputSchema, step.arguments, step.action);
    }
  }
  const schema = tools.find(t => t.name === 'set_value').inputSchema;
  assert.throws(() => check(schema, { elementId: 'agent:new-tab', value: 'x', wrong: true }, 'set_value'), /unknown field/);
  assert.throws(() => check(schema, { elementId: 'agent:new-tab', value: 17 }, 'set_value'), /value/);
  return { wikiExamples: wikiCalls.length, packagedGuides: docs.size };
});

const executed = await withSite(site => withClient({}, async ({ call, reject }) => {
  const session = wikiCalls[0].arguments.browserSession;
  await call('list_windows', session);
  const opened = (await call('set_value', session, { elementId: 'agent:new-tab', value: site.url + '/form/direct' })).meta.opened;
  const tab = opened.id;
  assert.equal(opened.headless, true);
  await reject(/BROWSER_HEADLESS/, 'activate_window', session, { browserTab: tab });
  const read = async () => (await call('accessibility_tree', session, { browserTab: tab })).page;
  const input = element(await read(), /Test entry/);
  await call('set_value', session, { elementId: input, value: 'Sample' });
  const filled = await read();
  assert.match(filled, /Sample/);
  const button = element(filled, /button "Commit"/);
  await call('click', session, { elementId: button });
  assert.match(await read(), /Saved Sample/);
  assert.equal(site.submissions.get('direct/'), 1);
  await reject(/BROWSER_SESSION_MISMATCH/, 'accessibility_tree', 'wrong', { browserTab: tab });
  await reject(/BROWSER_SESSION_MISMATCH/, 'accessibility_tree', 'default', { browserTab: tab }, true);
  const inferred = await call('accessibility_tree', undefined, { browserTab: tab });
  assert.equal(inferred.meta.browserSession, session);
  assert.match(inferred.page, /Saved Sample/);
  const inferredInput = element(inferred.page, /Test entry/);
  await call('set_value', undefined, { elementId: inferredInput, value: 'Inferred' });
  assert.match(await read(), /Inferred/);
  const batch = await call('batch', undefined, { browserTab: tab,
    steps: [{ action: 'set_value', arguments: { elementId: inferredInput, value: 'BatchInferred' } }] });
  assert.equal(batch.meta.ok, true);
  assert.match(await read(), /BatchInferred/);
  await reject(/INVALID_ARGUMENTS/, 'batch', session, { browserTab: tab,
    steps: [{ action: 'wait', arguments: { milliseconds: 1, browserSession: session } }] });
  await call('set_value', session, { elementId: tab + ':address', value: site.url + '/form/next' });
  await reject(/STALE|DOCUMENT_CHANGED|UNKNOWN_ELEMENT|ELEMENT_NOT_FOUND/, 'click', session, { elementId: button });
  assert.equal(site.submissions.size, 1);
  await call('close_window', session, { browserTab: tab });
  return { submitted: 1, staleRejected: true };
}));
console.log(JSON.stringify({ passed: true, validated, executed }));
