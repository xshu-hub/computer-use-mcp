import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { McpTestClient, disableDesktopForOfflineHealth } from './mcp-test-client.mjs';
import { brokerFixture } from './m2/integration/broker-fixture.mjs';

let broker;
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-stdio-smoke-'));
const tarball = process.argv[2];
const launcher = process.env.npm_execpath;
const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const args = tarball
  ? [launcher, 'exec', '--offline', '--yes', '--package', path.resolve(tarball), '--', 'cu-mcp']
  : [fileURLToPath(new URL('../mcp/server.mjs', import.meta.url))];

try {
  if (tarball) assert.ok(launcher, 'Run the tarball smoke test with npm run test:smoke -- <tarball>');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:WCU_|NODE_OPTIONS$)/i.test(key)));
  Object.assign(env, {
    WCU_DATA_DIR: root, NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1',
    WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
    WCU_RUN_LIVE_DESKTOP: process.env.WCU_RUN_LIVE_DESKTOP === '1' ? '1' : '0',
    WCU_BROWSER_EXTENSION_SETUP: '0',
    ...(process.env.WCU_RUN_LIVE_DESKTOP !== '1' ? { WCU_BROWSER_LANE: 'off' } : {}),
    ...(tarball ? { npm_config_cache: path.join(root, 'npm-cache'), npm_config_omit: 'optional' } : {}),
  });
  // Live health may start a shared broker that deliberately outlives
  // stdin. Track only the owner of this test's private data directory.
  if (process.platform === 'win32' && env.WCU_RUN_LIVE_DESKTOP === '1') {
    broker = await brokerFixture(env, root);
  }
  const client = new McpTestClient(process.execPath, args, { cwd: root, env });
  const closed = once(client.child, 'close');
  try {
    // npm exec starts with an empty cache and installs the local archive before
    // launching stdio. Keep the direct startup deadline and benchmark separate.
    const init = await client.init(tarball ? 60000 : 15000);
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.equal(init.serverInfo.name, 'cu-mcp');
    assert.equal(init.serverInfo.version, version);
    assert.equal(init.capabilities.tools.listChanged, true);
    const { tools } = await client.request('tools/list');
    assert.equal(tools.length, 26);
    assert.equal(new Set(tools.map(tool => tool.name)).size, 26);
    assert.ok(tools.every(tool => !['plan', 'task'].some(key => Object.hasOwn(tool.inputSchema.properties, key))));
    const { resources } = await client.request('resources/list');
    assert.equal(resources.filter(resource => resource.uri.startsWith('computer-use-mcp://wiki/')).length, 6);
    assert.equal(resources.filter(resource => resource.uri === 'wcu://learned-recall').length, 1);
    const { prompts } = await client.request('prompts/list');
    assert.deepEqual(prompts.map(prompt => prompt.name), ['learned-recall']);
    const recall = await client.request('prompts/get', { name: 'learned-recall', arguments: { query: 'Notepad' } });
    assert.equal(recall.messages[0].content.type, 'text');
    for (const { uri } of resources) {
      const { contents } = await client.request('resources/read', { uri });
      assert.ok(contents[0].text.length > 0, uri);
      if (uri === 'computer-use-mcp://wiki/mcp-tools') {
        assert.match(contents[0].text, /agent:new-tab/);
        assert.match(contents[0].text, /browserSession/);
        assert.match(contents[0].text, /taskListMode=auto/);
      }
    }

    const report = { entry: tarball ? 'npm exec' : 'node stdio', serverVersion: version, node: process.version, protocolVersion: init.protocolVersion, tools: tools.length, resources: resources.length };
    if (process.platform === 'win32') {
      // Keep the installed tool directory intact for the preceding assertions.
      // Scope health to the browser component when running the offline gate.
      if (process.env.WCU_RUN_LIVE_DESKTOP !== '1') await disableDesktopForOfflineHealth(client, env);
      const result = await client.call('health');
      assert.notEqual(result.isError, true, result.content[0].text);
      const health = JSON.parse(result.content[0].text);
      assert.equal(health.ok, true);
      if (process.env.WCU_RUN_LIVE_DESKTOP !== '1') assert.equal(health.computerUseEnabled, false);
      report.health = 'ok';
    }
    client.child.stdin.end();
    const [exitCode] = await closed;
    assert.equal(exitCode, 0, client.stderr);
    assert.equal(client.invalidStdoutLines, 0, 'stdio stdout must contain only JSON-RPC messages');
    assert.equal(client.buffer.trim(), '', 'stdio ended with a partial frame');
    console.log(JSON.stringify(report));
  } catch (error) {
    client.close();
    await closed.catch(() => {});
    throw new Error(`stdio smoke failed: ${error.message}\n${client.stderr.trim()}`, { cause: error });
  }
} finally {
  await broker?.shutdown();
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
