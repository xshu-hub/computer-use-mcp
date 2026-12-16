import assert from 'node:assert/strict';
import { createSessionToolState } from '../mcp/session-tools.mjs';
import { createLegacyProtocol } from '../mcp/protocol.mjs';
import { createServerConnection } from '../mcp/server.mjs';
import { normalizeConfig } from '../mcp/settings.mjs';

// A full-scope describe used to modify the shared validation schema. Also
// vary vision with the same taskListMode to exercise the cache key.
for (const [taskListMode, enabled] of [['plan', true], ['auto', false], ['auto', true], ['plan', false]]) {
  const config = normalizeConfig({ taskListMode, vision: { enabled } });
  const connection = createServerConnection({ getConfig: () => config });
  const rpc = createLegacyProtocol(connection);
  try {
    await rpc.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, () => {});
    const description = await rpc.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {
      name: 'windows_computer_use_tools', arguments: { operation: 'describe', names: ['snapshot'] },
    } }, () => {});
    const properties = JSON.parse(description.result.content[0].text).inputSchema.properties;
    assert.equal(!!properties.plan, taskListMode === 'plan');
    assert.equal(!!properties.task, taskListMode === 'plan');
    assert.equal(!!properties.vision, enabled);
    assert.equal(!!properties.visualRegion, enabled);
  } finally {
    rpc.close();
    await connection.close();
  }
}

const off = createSessionToolState({ defaultEnabled: 'off', computerUseEnabled: false });
assert.deepEqual(off.view(), { computerUse: false, browser: false });
off.set({ computerUse: true, browser: true });
assert.deepEqual(off.view(), { computerUse: false, browser: true }, 'Server configuration is the capability ceiling');
assert.throws(() => off.set({ browser: false, other: true }), /INVALID_ARGUMENTS/);
assert.equal(off.view().browser, true, 'A rejected patch applies no part of the update');
off.set({ browser: null });
assert.equal(off.view().browser, false);
assert.equal(off.view({ browser: true }).browser, true);

const app = createServerConnection();
const fresh = createServerConnection();
const protocol = createLegacyProtocol(app);
const sent = [];
let id = 0;
const call = (method, params) => protocol.handle({ jsonrpc: '2.0', method, params, id: ++id }, event => sent.push(event));
const tool = (name, args) => call('tools/call', { name: 'windows_computer_use_' + name, arguments: args });
const listing = async () => (await call('tools/list')).result.tools;
await call('initialize', { protocolVersion: '2025-11-25' });
const original = app.getSessionTools();
assert.notEqual(original.connectionId, fresh.getSessionTools().connectionId);
assert.deepEqual(app.setSessionTools({ computerUse: false }), { ...original, computerUse: false });
assert.deepEqual(await listing().then(tools => tools.filter(entry => entry.name.endsWith('launch_app'))), []);
assert.equal((await listing()).find(entry => entry.name.endsWith('snapshot')).inputSchema.properties.nativeWindowHandle, undefined);
const describe = await tool('tools', { operation: 'describe', names: ['snapshot'] });
assert.equal(JSON.parse(describe.result.content[0].text).inputSchema.properties.nativeWindowHandle, undefined);
assert.equal((await tool('click', { x: 1, y: 2 })).result.isError, true);
assert.match((await tool('click', { x: 1, y: 2, _wcuSessionTools: { computerUse: true } })).result.content[0].text, /WCU_POLICY_DENIED/);
assert.equal(sent.length, 1);
app.setSessionTools({ computerUse: false });
assert.equal(sent.length, 1, 'An identical capability view does not notify');
app.setSessionTools({ browser: false });
assert.deepEqual((await listing()).map(entry => entry.name), ['windows_computer_use_tools']);
assert.equal((await tool('wait', { milliseconds: 1 })).result.isError, true);
assert.equal(fresh.getSessionTools().computerUse, true);
assert.equal(sent.length, 2);
app.setSessionTools({ computerUse: null, browser: null });
assert.deepEqual(app.getSessionTools(), original);
protocol.close();
app.setSessionTools({ browser: false });
assert.equal(sent.length, 3, 'Closed connections receive no directory updates');
console.log(JSON.stringify({ passed: true, matrix: ['C-176', 'C-195', 'CFG-003'], scopedCatalogues: true, authorityCeiling: true }));
