import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { withStandaloneSession, parseToolJson } from './e2e/helpers.mjs';

const page = createServer((_request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<title>Batch fixture</title><main>Batch fixture</main>');
});
page.listen(0, '127.0.0.1');
await once(page, 'listening');
const prefix = 'windows_computer_use_';
try {
  await withStandaloneSession({ env: { WCU_TEST_LEGACY_BACKEND: '1', WCU_BROKER_MODE: 'off', WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_ATTACH_USER: '0', WCU_BROWSER_HEADLESS: '1',
    WCU_SETTINGS_JSON: JSON.stringify({ concurrency: { defaultBrowserSession: 'Series-A' } }) } }, async ({ client, control }) => {
    await control('session.begin', { turn: 21 });
    const opened = parseToolJson(await client.call(prefix + 'set_value', {
      elementId: 'new-tab', value: `http://127.0.0.1:${page.address().port}/`,
    }));
    assert.ok(opened.opened?.id, JSON.stringify(opened));
    const { id: browserTab } = opened.opened;
    const step = milliseconds => ({ action: 'wait', arguments: { milliseconds } });
    const batch = (browserSession, steps) => ({ browserTab, browserSession, steps });
    const completed = parseToolJson(await client.call(prefix + 'batch', batch('Series-A', [step(1), step(1)])));
    assert.equal(completed.ok, true, JSON.stringify(completed));
    assert.deepEqual(completed.steps.map(item => item.ok), [true, true]);
    const foreign = await client.call(prefix + 'batch', batch('Series-B', [step(1)]));
    assert.equal(foreign.isError, true, JSON.stringify(foreign));
    const active = client.requestWithId('series-stop', 'tools/call', {
      name: prefix + 'batch', arguments: batch('Series-A', [step(1), step(3000), step(1)]),
      _meta: { progressToken: 'series-stop' },
    });
    await client.waitForNotification(message => message.method === 'notifications/progress' &&
      message.params.progressToken === 'series-stop' && message.params.progress >= 1.5 / 4);
    client.notify('notifications/cancelled', { requestId: 'series-stop' });
    const interrupted = await active;
    const partial = JSON.parse(interrupted.content[0].text);
    assert.equal(partial.stopReason, 'cancelled', JSON.stringify(partial));
    assert.equal(partial.steps[0].ok, true);
    assert.equal(partial.steps[1].ok, false);
    assert.equal(partial.steps.length, 2);
    await control('session.end', { turn: 21 });
  });
  console.log('PASS series progress, workspace ownership, completed and cancelled batch receipts');
} finally {
  await new Promise(resolve => page.close(resolve));
}
