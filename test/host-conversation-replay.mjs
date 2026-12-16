import assert from 'node:assert/strict';
import { withStandaloneSession } from './e2e/helpers.mjs';

const prefix = 'windows_computer_use_';
await withStandaloneSession({ env: { WCU_TEST_LEGACY_BACKEND: '1', WCU_BROWSER_ENABLED: '0' } }, async ({ client, control }) => {
  assert.equal((await control('session.begin', { turn: 7 })).turnActive, true);
  const timeline = [];
  const args = { name: prefix + 'wait', arguments: { milliseconds: 300 } };
  const active = client.requestWithId('turn-7/1', 'tools/call', { ...args, _meta: { progressToken: 'turn-7' } }, 5000);
  await client.waitForNotification(message => message.method === 'notifications/progress' && message.params.progressToken === 'turn-7');
  const short = client.call(prefix + 'wait', { milliseconds: 1 }).then(reply => {
    assert.equal(JSON.parse(reply.content[0].text).milliseconds, 1);
    timeline.push('short');
  });
  await short;
  client.notify('notifications/cancelled', { requestId: 'turn-7/1' });
  const stopped = await active;
  assert.equal(stopped.isError, true);
  assert.match(stopped.content[0].text, /COMPUTER_USE_CANCELLED/);
  assert.deepEqual(timeline, ['short']);
  assert.equal((await control('session.end', { turn: 7 })).turnActive, false);
  assert.equal((await control('session.begin', { turn: 8 })).turn, 8);
  assert.equal((await client.call(prefix + 'wait', { milliseconds: 1 })).isError, undefined);
});
console.log('PASS trusted turn boundaries, independent timer progress and per-request cancellation');
