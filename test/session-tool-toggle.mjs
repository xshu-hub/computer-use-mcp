import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withStandaloneSession, assertStandaloneSessionIsolation } from './e2e/helpers.mjs';

await assertStandaloneSessionIsolation({ toggleBack: true, lazy: true });
await withStandaloneSession({ env: { WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1' } }, async session => {
  const initial = await session.control('session.status');
  assert.equal(initial.computerUse, false);
  await assert.rejects(session.control('session.set', { sessionId: 'another-connection', browser: false }),
    { code: 'WCU_CONTROL_SESSION_NOT_FOUND' });
  const enabled = await session.control('session.set', { computerUse: true, browser: true });
  assert.equal(enabled.computerUse, false);
  assert.equal(enabled.browser, true);
  assert.equal(enabled.connectionId, initial.connectionId);
});
await withStandaloneSession({}, async ({ client, control, dataRoot }) => {
  await control('session.status');
  const configPath = path.join(dataRoot, 'config.json');
  await writeFile(configPath, JSON.stringify({ browser: { enabled: false } }));
  await control('config.reload');
  const listing = await client.request('tools/list');
  const snapshot = listing.tools.find(tool => tool.name === 'windows_computer_use_snapshot');
  assert.equal(snapshot.inputSchema.properties.browserSession, undefined);
  assert.equal((await control('session.status')).browser, false);
});
console.log('PASS per-connection capability changes, global ceiling and authenticated session ownership');
