import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { listControlInstances, sendControlCommand } from '../../../mcp/control-channel.mjs';
import { createDraftObject, writeDraft } from '../../../mcp/workflow-recorder.mjs';
import { getCase, saveDraftAsWorkflow } from '../../../mcp/test-cases.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { brokerFixture } from './broker-fixture.mjs';
import { startHttpFixture } from './http-fixture.mjs';
import { REPO_ROOT } from './gate-lib.mjs';
import { assertTarballZeroNodeModules, buildZeroInjectionEnv } from './prod-entry-framework.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-prod-modes-'));
const tarball = process.argv.find(arg => arg.startsWith('--tarball='))?.slice('--tarball='.length);
const page = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' })
  .end('<title>Offline replay</title><button id="confirm">Confirm</button>'));
await new Promise(resolve => page.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + page.address().port;

async function verifyPackage(pkg, label, mode) {
  const data = path.join(root, label + '-' + mode);
  await mkdir(data);
  const configFile = path.join(data, 'config.json');
  await writeFile(configFile, JSON.stringify({
    computerUseEnabled: false, browser: { enabled: true, visible: false, attachUser: false, extension: false },
    vision: { enabled: true, fallbackMode: 'explicit' },
    learning: { mode: 'auto' },
    policy: { approvalMode: 'full-access' },
  }));
  const env = buildZeroInjectionEnv(data, { WCU_CONFIG_FILE: configFile, WCU_TEST_DIRECT_ADAPTER: mode === 'off' ? '1' : '0', WCU_BROWSER_LANE: 'on' });
  const broker = mode === 'auto' ? await brokerFixture(env, data) : null;
  const server = path.join(pkg, 'mcp', 'server.mjs');
  const cli = path.join(pkg, 'mcp', 'cli.mjs');
  const client = new McpTestClient(process.execPath, [server], { cwd: data,
    env: { ...env, WCU_SETTINGS_JSON: JSON.stringify({ chatDefault: 'off' }) } });
  let http;
  const trace = message => {
    if (process.env.WCU_TEST_TRACE) process.stderr.write(`${label}/${mode}: ${message}\n`);
  };
  async function call(request, action, args = {}) {
    const result = await request('tools/call', { name: action, arguments: args });
    assert.notEqual(result.isError, true, action + ' ' + result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  try {
    trace('writing workflow');
    const draft = createDraftObject({ expectedOrigin: origin, expectedRoute: '/',
      steps: [{ type: 'navigate', urlTemplate: origin + '/', origin }] });
    await writeDraft(draft, env);
    await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'Offline navigation' }, env);
    await client.init(15000);
    const scope = { env, controlRoot: loadStartup({ env, argv: [] }).paths.controlRoot };
    let instance;
    for (let attempt = 0; attempt < 120 && !instance; attempt++) {
      instance = (await listControlInstances(scope)).find(item => item.instanceId.startsWith(`wcu-${client.child.pid}-`));
      if (!instance) await delay(50);
    }
    assert.ok(instance, 'stdio control channel must be discoverable');
    const { result } = await sendControlCommand({ ...scope, instanceId: instance.instanceId,
      action: 'session.set', params: { browser: true } });
    assert.equal(result.browser, true);
    const request = (method, params) => client.request(method, params, 20000);
    const workspace = { browserSession: 'SharedName' };
    const opened = await call(request, 'set_value', { ...workspace, elementId: 'agent:new-tab', value: origin + '/' });
    trace('browser tab opened');
    assert.ok(opened.opened?.id);
    const discovery = await call(request, 'list_windows', workspace);
    assert.deepEqual(discovery.windows, []);
    assert.ok(discovery.browserLane.browsers.flatMap(browser => browser.tabs).some(tab => tab.id === opened.opened.id));
    const replay = await call(request, 'batch', { ...workspace, browserTab: opened.opened.id,
      testCase: { operation: 'run', name: 'Offline navigation' } });
    trace('workflow replay returned');
    assert.equal(replay.ok, true);
    const genericBatch = await call(request, 'batch', { ...workspace, browserTab: opened.opened.id,
      steps: [{ action: 'wait', arguments: { milliseconds: 1 } }] });
    assert.equal(genericBatch.completed, 1, 'an explicitly enabled browser can batch with chatDefault=off');
    const httpEnv = { ...env, WCU_TEST_CASE_DIR: path.join(data, 'http-test-cases') };
    await writeDraft(draft, httpEnv);
    await saveDraftAsWorkflow({ draftId: draft.draftId, name: 'Offline navigation' }, httpEnv);
    http = await startHttpFixture({ cli, entry: mode === 'off' ? server : cli, env: httpEnv, cwd: data });
    await http.initialize();
    trace('HTTP initialized');
    const httpListing = await call(http.request, 'list_windows', workspace);
    assert.ok(!(httpListing.browserLane.browsers ?? []).flatMap(browser => browser.tabs).some(tab => tab.id === opened.opened.id));
    assert.equal((await call(http.request, 'wait', { milliseconds: 1 })).milliseconds, 1);
    assert.equal((await call(http.request, 'batch', { testCase: { operation: 'show', name: 'Offline navigation' } })).ok, true);
    assert.equal((await call(http.request, 'batch', { experience: { operation: 'list' } })).ok, true);
    const openedForSave = await call(http.request, 'set_value', { elementId: 'agent:new-tab', value: origin + '/' });
    const saved = await call(http.request, 'batch', { browserTab: openedForSave.opened.id,
      testCase: { operation: 'save', name: 'HTTP browser case', steps: [{ action: 'expectText', name: 'Confirm' }] } });
    assert.equal(saved.ok, true);
    assert.equal((await getCase('HTTP browser case', httpEnv)).target.kind, 'browser');
    await assert.rejects(getCase('HTTP browser case', env), /TEST_CASE_NOT_FOUND/);
    const html = path.join(data, 'approved-file.html');
    await writeFile(html, '<title>Approved synthetic file</title>');
    assert.ok((await call(http.request, 'set_value', { elementId: 'agent:new-tab', value: pathToFileURL(html).href })).opened?.id,
      'production HTTP must apply the full-access approval adapter');
    await call(request, 'close_window', workspace);
    if (broker) {
      const frontend = await broker.attach();
      try {
        const status = await frontend.request('vision', 'health', {});
        assert.equal(status.running, false);
      } finally { await frontend.adapter.close(); }
    }
    assert.equal(client.invalidStdoutLines, 0);
    return { browserWorkspace: true, workflowReplay: replay.ok, transportScopeIsolation: true, visionConfigured: true };
  } finally {
    trace('closing runtimes');
    try { await http?.close(); }
    finally {
      await client.closeAsync(6000);
      await broker?.shutdown();
    }
  }
}

try {
  const packages = [['source', REPO_ROOT]];
  if (tarball) {
    const output = path.join(root, 'extracted');
    await mkdir(output);
    const result = spawnSync(process.platform === 'win32' ? 'tar.exe' : 'tar', ['-xzf', tarball, '-C', output], { windowsHide: true });
    assert.equal(result.status, 0);
    const pkg = path.join(output, 'package');
    assertTarballZeroNodeModules(pkg);
    packages.push(['tarball', pkg]);
  }
  const evidence = {};
  for (const [label, pkg] of packages) {
    const off = await verifyPackage(pkg, label, 'off');
    const auto = await verifyPackage(pkg, label, 'auto');
    assert.deepEqual(auto, off);
    evidence[label] = auto;
  }
  console.log(JSON.stringify({ passed: true, evidence }));
} finally {
  const closed = new Promise(resolve => page.close(resolve));
  page.closeAllConnections();
  await closed;
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 });
}
