// P2 design probe, not a distributed CLI. The parent owns a single live
// Tools connection. Each short-lived, directly spawned command only has
// one inherited IPC channel. There is no listener or shared token file.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { withSite } from './fixture-site.mjs';
import path from 'node:path';
import { withClient, element, packageRoot } from './tools-client.mjs';

if (process.argv[2] === '--owner-child') {
  assert.ok(process.send);
  const [op, name] = process.argv.slice(3);
  assert.ok(['list', 'describe', 'call'].includes(op));
  let body = '';
  for await (const chunk of process.stdin) body += chunk;
  const reply = once(process, 'message');
  process.send({ op, name, args: body ? JSON.parse(body) : {} });
  const [result] = await reply;
  if (result.error) process.exitCode = 1;
  process.stdout.write(JSON.stringify(result) + '\n');
  process.disconnect();
} else {
  const usage = (...args) => execFileSync(process.execPath, [path.join(packageRoot, 'mcp/cli.mjs'), ...args],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 });
  const brief = usage('--help');
  assert(brief.trim().split(/\r?\n/).length <= 10);
  for (const name of ['install', 'doctor', 'ui', '--help --all']) assert(brief.includes(name));
  assert.match(brief, /cu-mcp install/);
  assert.doesNotMatch(brief, /computer-use-mcp/);
  assert.doesNotMatch(brief, /http pair|tools\/call|--schema-compat/);
  assert.equal(usage('help', 'install'), usage('install', '-h'));
  assert.match(usage('install', '-h'), /--dry-run/);
  const help = usage('--help', '--all');
  for (const hint of ['serve --http', 'http pair', 'http revoke', 'tools/call']) {
    assert.ok(help.includes(hint), 'missing CLI guidance for ' + hint);
  }
  const report = await withSite(site => withClient({}, async ({ list, call }) => {
    const commands = [];
    const session = 'one-task';
    const allowed = new Set(['set_value', 'accessibility_tree', 'click', 'close_window']);
    async function route({ op, name, args }) {
      if (!['list', 'describe', 'call'].includes(op) || !args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('Invalid command');
      }
      const tools = (await list()).filter(t => allowed.has(t.name) && t.inputSchema.properties.browserSession);
      if (op === 'list') return tools.map(t => t.name);
      const tool = tools.find(t => t.name === name);
      if (!tool) throw new Error('Unknown tool');
      if (op === 'describe') return tool.inputSchema;
      if (Object.hasOwn(args, 'browserSession')) throw new Error('Owner selects the workspace');
      return call(name, session, args);
    }
    async function command(op, name, args, expectError = false) {
      const child = fork(import.meta.filename, ['--owner-child', op, ...(name ? [name] : [])],
        { silent: true, windowsHide: true, timeout: 45000, execArgv: [] });
      commands.push(child.pid);
      const closed = once(child, 'close');
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
      child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
      child.once('message', async request => {
        let reply;
        try { reply = await route(request); }
        catch (err) { reply = { error: err.message }; }
        if (child.connected) child.send(reply, () => {});
      });
      child.stdin.end(args ? JSON.stringify(args) : '');
      const [code] = await closed;
      assert.equal(code, expectError ? 1 : 0, stderr || stdout.slice(0, 300));
      return JSON.parse(stdout);
    }
    const invoke = (name, args, negative) => command('call', name, args, negative);
    assert.deepEqual((await command('list')).sort(), [...allowed].sort());
    assert.match((await invoke('batch', { actions: [] }, true)).error, /Unknown tool/);
    assert.ok((await command('describe', 'set_value')).properties.elementId);
    const opened = await invoke('set_value', { elementId: 'agent:new-tab', value: site.url + '/form/owner' });
    const browserTab = opened.meta.opened.id;
    const read = async () => (await invoke('accessibility_tree', { browserTab })).page;
    const field = element(await read(), /textbox "Test entry"/);
    await invoke('set_value', { elementId: field, value: 'Across commands' });
    const form = await read();
    assert.match(form, /Across commands/);
    const wrong = await invoke('accessibility_tree', { browserTab, browserSession: 'other' }, true);
    assert.match(wrong.error, /Owner selects/);
    await invoke('click', { elementId: element(form, /button "Commit"/) });
    assert.match(await read(), /Saved Across commands/);
    for (let i = 0; i < 50 && !site.submissions.has('owner/'); i++) await delay(20);
    assert.equal(site.submissions.get('owner/'), 1);
    await invoke('close_window', {});
    const stale = await invoke('set_value', { elementId: field, value: 'expired' }, true);
    assert.match(stale.error, /STALE|UNKNOWN|NOT_FOUND|CLOSED|MISMATCH|not found|does not exist/i);
    assert.equal(site.submissions.get('owner/'), 1);
    return { commands: commands.length, workspace: session, disallowedRejected: true, overrideRejected: true, staleRejected: true, submissions: 1 };
  }));
  assert.equal(report.connections, 1);
  assert.equal(report.calls, 8);
  assert.equal(report.commands, 12);
  console.log(JSON.stringify(report));
}
