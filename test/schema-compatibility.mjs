import assert from 'node:assert/strict';
import { withStandaloneSession } from './e2e/helpers.mjs';

const prefix = 'windows_computer_use_';
await withStandaloneSession({ args: ['--schema-compat=relaxed'] }, async ({ client }) => {
  const { tools } = await client.request('tools/list');
  const advertised = tools.find(tool => tool.name === prefix + 'health');
  assert.deepEqual(advertised.inputSchema, { type: 'object', additionalProperties: false });
  const keypress = tools.find(tool => tool.name === prefix + 'keypress');
  assert.equal(keypress.inputSchema.properties.thenKeys.items.items.type, 'string');
  const described = await client.call(prefix + 'tools', { operation: 'describe', names: ['health'] });
  assert.deepEqual(JSON.parse(described.content[0].text).inputSchema,
    { type: 'object', additionalProperties: false, properties: {} });
  const invalid = await client.call(prefix + 'keypress', { keys: ['Enter'], thenKeys: ['Enter'] });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /INVALID_ARGUMENTS/);
});
console.log('PASS relaxed advertisement, canonical describe and strict call validation');
