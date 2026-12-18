import assert from 'node:assert/strict';
import { createLegacyProtocol } from '../mcp/protocol.mjs';

// Use the in-process directory only. No desktop or browser runtime is started.
process.env.WCU_SETTINGS_JSON = JSON.stringify({ taskListMode: 'auto', vision: { enabled: false } });
process.env.WCU_TOOL_MODE = 'full';
process.env.WCU_COMPUTER_USE_ENABLED = '1';
process.env.WCU_BROWSER_ENABLED = '1';
delete process.env.WCU_ENABLED_TOOLS;
delete process.env.WCU_VISION_MODELS;
const { createServerConnection } = await import('../mcp/server.mjs');
const settings = (taskListMode, vision) => ({
  computerUseEnabled: true, browser: { enabled: true }, taskListMode, vision: { enabled: vision },
});
let config = settings('plan', true);
const left = createServerConnection({ getConfig: () => config, legacyApproval: false });
const right = createServerConnection({ getConfig: () => settings('auto', false) });
const protocol = createLegacyProtocol(left);
const describe = (app, name) => {
  const result = app.manageDirectory({ operation: 'describe', names: [name] });
  assert.equal(result.isError, undefined, result.content[0].text);
  return JSON.parse(result.content[0].text).inputSchema.properties;
};

try {
  // A description in a full session must not modify the canonical tool definition.
  assert.ok(describe(left, 'click').plan);
  assert.equal(describe(right, 'click').plan, undefined);
  assert.ok(describe(left, 'click').task);
  config = settings('auto', true);
  assert.equal(describe(left, 'click').task, undefined);
  assert.ok(describe(left, 'find').visualRegion);
  assert.equal(describe(right, 'find').visualRegion, undefined);
  assert.equal(describe(right, 'snapshot').vision, undefined);
  assert.ok(describe(left, 'snapshot').vision);
  config = settings('auto', false);
  assert.equal(describe(left, 'snapshot').visualRegion, undefined);
  config = settings('auto', true);
  assert.ok(describe(left, 'snapshot').visualRegion);
  left.setSessionTools({ computerUse: false });
  assert.equal(describe(left, 'snapshot').nativeWindowHandle, undefined);
  assert.equal(describe(left, 'snapshot').vision, undefined);
  left.setSessionTools({ computerUse: true });
  assert.ok(describe(left, 'snapshot').nativeWindowHandle);

  const request = (names, extra = {}, _meta) => protocol.handle({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'tools', arguments: { operation: 'describe', names, ...extra }, _meta },
  });
  const first = (await request(['health'])).result;
  assert.equal(first.isError, undefined);
  // Requests with metadata use the regular tool executor.
  assert.deepEqual((await request(['health'], {}, {})).result, first);
  assert.deepEqual((await request(['health', 'health'])).result, first);
  assert.match((await request([])).result.content[0].text, /requires at least one name/);
  const multi = (await request(['health', 'click', 'health'])).result;
  assert.deepEqual(JSON.parse(multi.content[0].text).tools, [
    JSON.parse(first.content[0].text), JSON.parse((await request(['click'])).result.content[0].text),
  ]);
  assert.deepEqual((await request(['health', 'click'], {}, {})).result, multi);
  assert.match((await request(['health', 'missing'])).result.content[0].text, /^Unknown tool:/);
  const wait = JSON.parse((await request(['wait'])).result.content[0].text);
  assert.deepEqual(wait.inputSchema.required, ['milliseconds']);
  assert.equal(wait.inputSchema.properties.milliseconds.default, undefined);
  assert.match((await request(['missing'])).result.content[0].text, /^Unknown tool:/);
  assert.match((await request(['*'])).result.content[0].text, /^INVALID_ARGUMENTS/);
  assert.match((await request(['health'], { unknown: true })).result.content[0].text, /unknown property/);
  const override = { _wcuSessionTools: { computerUse: true } };
  assert.match((await request(['health'], override)).result.content[0].text, /^INVALID_ARGUMENTS/);
  assert.match((await request(['health'], override, {})).result.content[0].text, /^WCU_POLICY_DENIED/);
  console.log(JSON.stringify({ describeScope: true, plan: true, vision: true, sessionComponents: true }));
} finally {
  protocol.close();
  await Promise.all([left.close(), right.close()]);
}
