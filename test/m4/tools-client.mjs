// Only this harness provisions local processes and a throwaway data root.
// The task receives a Tools client, never the server's filesystem or shell.
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpTestClient } from '../mcp-test-client.mjs';
import { brokerFixture } from '../m2/integration/broker-fixture.mjs';
import { startHttpFixture } from '../m2/integration/http-fixture.mjs';
import { buildZeroInjectionEnv } from '../m2/integration/prod-entry-framework.mjs';

export const packageRoot = path.resolve(process.argv.find(a => a.startsWith('--package='))?.slice(10)
  ?? path.join(import.meta.dirname, '../..'));

export function element(page, pattern) {
  const line = page.split('\n').find(row => pattern.test(row));
  const id = line?.match(/\[(t[0-9a-z]+:\d+)\]/)?.[1];
  assert.ok(id, 'Missing element ' + pattern + '\n' + page.slice(0, 1000));
  return id;
}

export async function withClient({ transport = 'stdio', keep = false, config = {}, prepare }, task, nextSession) {
  const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-tools-')));
  const report = { transport, connections: 1, calls: 0, errors: 0, cleaned: false };
  let client, broker;
  try {
    const file = path.join(root, 'config.json');
    const downloads = path.join(root, 'downloads');
    await writeFile(file, JSON.stringify({
      computerUseEnabled: false,
      browser: { enabled: true, visible: false, attachUser: false, extension: false, signIn: keep, downloadsDir: downloads },
      policy: { approvalMode: 'full-access' }, ...config,
    }));
    const env = buildZeroInjectionEnv(root, {
      WCU_CONFIG_FILE: file, WCU_TEST_DIRECT_ADAPTER: '0', WCU_BROWSER_LANE: 'on',
      WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN: keep ? '1' : '0',
      WCU_BROWSER_APP: process.env.WCU_TEST_CHROMIUM_APP || 'chrome',
    });
    await prepare?.({ env, root });
    broker = await brokerFixture(env, root);
    assert.ok(!Object.hasOwn(broker.startup.config.concurrency, 'brokerMode'));
    const server = path.join(packageRoot, 'mcp/server.mjs');
    const cli = path.join(packageRoot, 'mcp/cli.mjs');
    const stdio = transport === 'stdio';
    const modern = transport === 'http-modern';
    client = stdio ? new McpTestClient(process.execPath, [server], { cwd: root, env })
      : await startHttpFixture({ cli, env, cwd: root, protocol: modern ? 'modern' : 'legacy' });
    const init = stdio ? await client.init({ capabilities: {}, timeout: 20000 }) : await client.initialize();
    if (modern) assert.deepEqual(init.supportedVersions, ['2026-07-28']);
    report.protocolVersion = modern ? init.supportedVersions[0] : init.protocolVersion;
    const list = async () => (await client.request('tools/list')).tools;
    const tools = await list();
    report.tools = tools.length;
    const raw = (tool, session, args = {}, meta = false, streamSignal) => {
      report.calls++;
      const params = { name: tool, arguments: session && !meta ? { browserSession: session, ...args } : args };
      if (meta) params._meta = { 'computer-use-mcp/browserSession': session };
      return stdio ? client.request('tools/call', params, 40000) : client.request('tools/call', params, false, streamSignal);
    };
    const call = async (...args) => {
      const result = await raw(...args);
      if (result.isError) throw new Error(args[0] + ': ' + result.content[0].text);
      const [first, ...rest] = result.content.filter(item => item.type === 'text');
      return { meta: JSON.parse(first.text), page: rest.map(item => item.text).join('\n'),
        images: result.content.filter(item => item.type === 'image').length };
    };
    const reject = async (error, ...args) => {
      const result = await raw(...args);
      assert.equal(result.isError, true, args[0] + ' was expected to fail');
      assert.match(result.content[0].text, error);
      report.errors++;
    };
    const open = async (name, value, meta = false) => {
      const result = await call('set_value', name, { elementId: 'agent:new-tab', value }, meta);
      assert.ok(result.meta.opened?.id);
      return result.meta.opened.id;
    };
    const tabs = async (name, meta = false) => {
      const { meta: result } = await call('list_windows', name, {}, meta);
      assert.deepEqual(result.windows, []);
      return (result.browserLane.browsers ?? []).flatMap(b => b.tabs.map(t => t.id));
    };
    const pending = (tool, session, args) => {
      if (modern) {
        const controller = new AbortController();
        return { promise: raw(tool, session, args, false, controller.signal),
          cancel: () => controller.abort() };
      }
      const id = client.next;
      assert.ok(Number.isSafeInteger(id));
      const promise = raw(tool, session, args);
      return { promise, cancel: () => client.cancel(id) };
    };
    const agent = { call, open, tabs, reject, list, tools, pending, instructions: init.instructions };
    Object.assign(report, await task(agent, { downloads }));
    report.broker = existsSync(broker.files.descriptor) ? 'attached' : 'idle';
    if (stdio) {
      if (nextSession) {
        await client.closeAsync(8000);
        assert.equal(client.invalidStdoutLines, 0);
        assert.deepEqual(client.serverRequests, []);
        client = new McpTestClient(process.execPath, [server], { cwd: root, env });
        const followup = await client.init({ capabilities: {}, timeout: 20000 });
        report.connections++;
        Object.assign(report, await nextSession({ ...agent, tools: await list(), instructions: followup.instructions }));
      }
      assert.equal(client.invalidStdoutLines, 0);
      assert.deepEqual(client.serverRequests, [], 'A Tools-only task must not require client callbacks');
    } else if (!modern) await client.endSession();
  } finally {
    try {
      if (transport === 'stdio') await client?.closeAsync(8000);
      else await client?.close();
    } finally {
      try { await broker?.shutdown(); }
      finally { await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
    }
    report.cleaned = !existsSync(root);
    assert.ok(report.cleaned);
  }
  return report;
}
