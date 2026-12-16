import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, cp, mkdir, rm, readdir } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { buildZeroInjectionEnv } from '../../m2/integration/prod-entry-framework.mjs';
import { brokerFixture } from '../../m2/integration/broker-fixture.mjs';
import { packageRoot } from '../tools-client.mjs';
import { saveForm } from '../saved-form.mjs';
import { toolsFor } from './policy.mjs';
import { withPages, value, rule } from './site.mjs';

export const relay = path.join(import.meta.dirname, 'relay.mjs');

async function desktop(root, run) {
  if (process.env.WCU_RUN_LIVE_DESKTOP !== '1' || process.platform !== 'win32') throw new Error('Requires authorized Windows fixture');
  const fixture = spawn('powershell.exe', ['-NoProfile', '-Sta', '-File',
    path.resolve(import.meta.dirname, '../../uia-native-fixture.ps1'), root],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(fixture, 'close'), state = {};
  createInterface({ input: fixture.stdout }).on('line', line => { try { Object.assign(state, JSON.parse(line)); } catch {} });
  try {
    for (let i = 0; i < 200 && !state.ready && fixture.exitCode === null; i++) await delay(100);
    if (!state.ready || !state.hwnd || state.pid !== fixture.pid) throw new Error('No dedicated fixture window');
    return await run(state);
  } finally {
    await writeFile(path.join(root, 'native-command.json'), '{"id":89,"action":"quit"}').catch(() => {});
    const timer = setTimeout(() => fixture.kill(), 3000);
    await closed;
    clearTimeout(timer);
  }
}

async function readEvents(root) {
  const files = (await readdir(root)).filter(f => /^audit-\d+\.ndjson$/.test(f));
  const rows = await Promise.all(files.map(async f => (await readFile(path.join(root, f), 'utf8')).trim().split('\n').map(s => JSON.parse(s))));
  return rows.flat().sort((a, b) => a.time - b.time);
}

export async function fixture(task, skill, run) {
  return withPages(task, async ({ urls, answers, state, invalidate }) => {
    const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-host-')));
    const workspace = path.join(root, 'task');
    const config = path.join(root, 'config.json');
    const manifest = path.join(root, 'target.json');
    const native = task === 'desktop';
    const settings = { WCU_CONFIG_FILE: config, WCU_BROKER_MODE: 'auto', WCU_BROWSER_LANE: native ? 'off' : 'on',
      WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_SIGNIN: '0', WCU_BROWSER_APP: process.env.WCU_TEST_CHROMIUM_APP || 'chrome',
      WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'), WCU_RUN_LIVE_DESKTOP: native ? '1' : '0' };
    const env = buildZeroInjectionEnv(root, settings);
    let broker, owner;
    try {
      await mkdir(workspace);
      if (skill) await cp(path.join(packageRoot, 'skills/computer-use'), path.join(workspace, '.agents/skills/computer-use'), { recursive: true });
      await writeFile(config, JSON.stringify({
        computerUseEnabled: native,
        tools: { preset: 'custom', enabledTools: toolsFor(task) },
        browser: { enabled: !native, attachUser: false, visible: false, extension: false, signIn: false },
        learning: { mode: 'explicit', requireExplicitIntent: true }, llm: { provider: 'off' },
        policy: { approvalMode: 'full-access' },
      }));
      if (task === 'workflow') await saveForm(env, urls[0]);
      broker = await brokerFixture(env, root);
      // The CLI can terminate all child processes on exit. Keep the shared
      // Broker in the harness job until a new client has verified persistence.
      owner = await broker.attach({ transport: 'local-control' });
      const execute = async ({ hwnd, pid } = {}) => {
        await writeFile(manifest, JSON.stringify({ task, root, settings, hwnd, pid, urls, invalidate,
          entry: path.join(packageRoot, 'mcp/server.mjs') }));
        return run({ task, skill, urls, workspace, manifest, hwnd });
      };
      let delivered;
      const result = native ? await desktop(root, async app => {
        const outcome = await execute(app);
        delivered = app.text === value;
        return outcome;
      }) : await execute();
      const events = await readEvents(root);
      let notes = 0, recalled = false;
      if ((task === 'learn' || task === 'form') && events.some(e => e.event === 'end' && e.opened)) {
        // Verify via a fresh, independent stdio process, outside the host counts.
        const { McpTestClient } = await import('../../mcp-test-client.mjs');
        const client = new McpTestClient(process.execPath, [path.join(packageRoot, 'mcp/server.mjs')], { cwd: root, env });
        try {
          await client.init({ capabilities: {} });
          const open = await client.call('windows_computer_use_set_value', { elementId: 'agent:new-tab', value: urls[0] });
          if (open.isError) throw new Error('Fresh verification failed to reopen the test page');
          const browserTab = JSON.parse(open.content[0].text).opened.id;
          const list = await client.call('windows_computer_use_batch', { browserTab, experience: { operation: 'list' } });
          if (list.isError) throw new Error('Fresh verification failed to retrieve notes');
          const found = JSON.parse(list.content[0].text).notes;
          notes = found.length;
          recalled = notes === 1 && found[0].note === rule;
          await client.call('windows_computer_use_close_window', { browserTab });
        } finally { await client.closeAsync(8000); }
      }
      return { result, events, answers, delivered, notes, recalled, ...state };
    } finally {
      try {
        await owner?.adapter.close();
        await broker?.shutdown();
      }
      finally { await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
    }
  });
}
