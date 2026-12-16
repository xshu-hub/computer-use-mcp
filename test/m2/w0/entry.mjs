import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpTestClient } from '../../mcp-test-client.mjs';
import { withStandaloneSession } from '../../e2e/helpers.mjs';
import { appForUrl, appendChannel, readApp, saveNote } from '../../../mcp/experience.mjs';
import { normalizeContext } from '../../../mcp/scoped-state.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { userIdentityHash } from '../../../mcp/control-channel.mjs';

const suite = process.argv[2];
const root = mkdtempSync(path.join(os.tmpdir(), 'wcu-w0-entry-'));
const configFile = path.join(root, 'config.json');
const env = { ...process.env, NODE_ENV: 'test', WCU_TEST_LEGACY_BACKEND: '1', WCU_BROKER_MODE: 'off',
  WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
  WCU_DATA_DIR: root, WCU_CONFIG_FILE: configFile };
delete env.WCU_SETTINGS_JSON;
const launch = (entry, extraEnv = {}, argv = []) => new McpTestClient(process.execPath, [`mcp/${entry}.mjs`, ...argv], {
  env: { ...env, ...extraEnv },
});
async function withClient(entry, extraEnv, test, argv) {
  const client = launch(entry, extraEnv, argv);
  try { await test(client); }
  catch (error) { throw new Error(`${entry} fixture failed: ${client.stderr}`, { cause: error }); }
  finally { await client.closeAsync(); }
}
const names = async client => (await client.request('tools/list')).tools.map(tool => tool.name);
// Keep this expected wire response independent of the server implementation.
const planRequiredText = "PLAN_REQUIRED: Nothing was done. The first Computer Use MCP call of each turn must include plan, the turn's 3–6 main tasks, short, in the user's language, and task, the 1-based plan task it serves. Repeat this call with plan and task.";
const planRequired = { isError: true, content: [{ type: 'text', text: 'Error: ' + planRequiredText }],
  error: { message: planRequiredText } };

try {
  if (!suite || suite === 'config') {
    for (const entry of ['server', 'cli']) {
      writeFileSync(configFile, '{}');
      await withClient(entry, {}, async client => assert.equal((await names(client)).length, 26));
      for (const [file, extraEnv] of [
        [{ session: { defaultEnabled: 'off' } }, {}],
        [{}, { WCU_SETTINGS_JSON: JSON.stringify({ chatDefault: 'off' }) }],
        [{}, { WCU_SETTINGS_JSON: JSON.stringify({ session: { defaultEnabled: 'off' } }) }],
      ]) {
        writeFileSync(configFile, JSON.stringify(file));
        await withClient(entry, extraEnv, async client => {
          assert.deepEqual(await names(client), ['windows_computer_use_tools']);
        });
      }
    }
    const nested = { session: { defaultEnabled: 'off', requireInitialPlan: true },
      privacy: { discovery: 'anonymous', windowCapture: 'print-window-only' },
      concurrency: { defaultBrowserSession: 'Nested' } };
    writeFileSync(configFile, JSON.stringify(nested));
    const projected = JSON.parse(loadStartup({ env, argv: [] }).toStdioEnv().WCU_SETTINGS_JSON);
    for (const [group, values] of Object.entries(nested)) {
      for (const [key, value] of Object.entries(values)) assert.equal(projected[group]?.[key], value, group + '.' + key);
    }
    const gecko = path.join(root, 'gecko');
    mkdirSync(gecko);
    writeFileSync(path.join(gecko, 'application.ini'), '[App]\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n');
    writeFileSync(configFile, JSON.stringify({ browser: { app: 'custom', path: path.join(gecko, 'fixture.exe') } }));
    const preload = path.join(root, 'keep-inherited-browser-env.mjs');
    writeFileSync(preload, `process.env = new Proxy(process.env, {
      set(env, key, value) { return key === 'WCU_BROWSER_EXE' || Reflect.set(env, key, value); }
    });`);
    await withClient('server', { WCU_BROWSER_EXE: '', NODE_OPTIONS: '--import=' + pathToFileURL(preload).href }, async client => {
      assert.match((await client.init()).instructions, /Experimental Firefox-family browser lane/);
      const wait = await client.call('windows_computer_use_wait', { milliseconds: 1 });
      assert.equal(wait.isError, undefined);
      // Runtime initialization installed a dynamic config reader. The inherited
      // env must still lack the path when the instructions are rebuilt.
      const init = await client.init();
      assert.match(init.instructions, /Experimental Firefox-family browser lane/);
    });
  }
  if (!suite || suite === 'plan') {
    await withStandaloneSession({ env: { WCU_BROKER_MODE: 'off', WCU_TEST_LEGACY_BACKEND: '1', WCU_BROWSER_ENABLED: '0' } },
      async ({ client, control, dataRoot }) => {
        const wait = extra => client.call('windows_computer_use_wait', { milliseconds: 1, ...extra });
        await control('session.begin', { turn: 4 });
        writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({ taskListMode: 'plan',
          session: { requireInitialPlan: true }, concurrency: { defaultBrowserSession: 'Latest' } }));
        assert.equal((await control('config.reload')).ok, true);
        const listed = (await client.request('tools/list')).tools.find(tool => tool.name === 'windows_computer_use_wait');
        assert.ok(listed.inputSchema.properties.plan);
        const first = await Promise.all([wait(), wait()]);
        for (const reply of first) assert.deepEqual(reply, planRequired);
        assert.deepEqual(await wait({ plan: ['  '] }), planRequired);
        assert.equal((await wait({ plan: ['Check timer'] })).isError, undefined);
        assert.equal((await wait()).isError, undefined);
        await control('session.end', { turn: 4 });
        assert.equal((await wait()).isError, undefined, 'ordinary implicit turns do not require a plan');
        assert.equal((await control('session.begin', { turn: 4 })).turnActive, true);
        assert.deepEqual(await wait(), planRequired);
      });
  }
  if (!suite || suite === 'settlement') {
    await withStandaloneSession({ env: { WCU_BROKER_MODE: 'off', WCU_TEST_LEGACY_BACKEND: '1', WCU_BROWSER_ENABLED: '0', WCU_LEARNING_MODE: 'auto' } },
      async ({ client, control, dataRoot }) => {
        const { connectionId } = await control('session.begin', { turn: 5 });
        await client.call('windows_computer_use_wait', { milliseconds: 1 });
        const storeEnv = { WCU_DATA_DIR: dataRoot };
        const app = appForUrl('https://example.test');
        const { note } = await saveNote(app, { text: 'Check the saved state.' }, storeEnv);
        const { scopeKey } = normalizeContext({ connectionId, principal: `local-user:${userIdentityHash({})}` });
        await appendChannel({ kind: 'shown', scopeKey, turn: `${connectionId}:5`, app: app.key, ids: [note.id], at: Date.now() }, storeEnv);
        const blocker = path.join(dataRoot, 'experience', 'settlement-ledger.json');
        mkdirSync(blocker);
        try {
          await assert.rejects(control('session.end', { turn: 5 }));
          assert.equal((await readApp(app.key, storeEnv)).notes[0].wins, 0);
        } finally { rmdirSync(blocker); }
        await control('session.end', { turn: 5 });
        await control('session.end', { turn: 5 });
        assert.equal((await readApp(app.key, storeEnv)).notes[0].wins, 1);
      });
  }
  console.log('PASS W0 normal entry configuration and isolated routing');
} finally {
  rmSync(root, { recursive: true, force: true });
}
