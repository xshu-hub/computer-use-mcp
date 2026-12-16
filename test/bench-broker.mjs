// Cold Windows broker startup with isolated test endpoints. No desktop input.
import assert from 'node:assert/strict';
import { browserFixture, browserWaveStats } from './browser-fixture.mjs';
import { attachFrontends, startFrontend } from './m2/broker/frontend-fixture.mjs';

const [clients = 4, rounds = 4] = process.argv.slice(2).map(Number);
assert.equal(process.platform, 'win32', 'This benchmark uses isolated Windows IPC endpoints');
assert.ok(Number.isInteger(clients) && clients >= 1 && clients <= 8);
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 100);

const samples = new Map([['initialize', []], ['coldAttach', []], ['warmAttach', []]]);
const launches = [];
for (let i = 0; i < rounds; i++) {
  const fixture = await browserFixture('auto', { WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '0' });
  const env = { ...fixture.env, WCU_BROKER_FIXTURE_ROOT: fixture.env.WCU_DATA_DIR };
  const fronts = [];
  try {
    const start = performance.now();
    for (let index = 0; index < clients; index++) fronts.push(startFrontend(env));
    await Promise.all(fronts.map(front => front.ready));
    samples.get('initialize').push(performance.now() - start);
    const { attachments, coldAttachMs, startupLaunches } = await attachFrontends(fronts);
    const brokerPid = attachments[0].brokerPid;
    assert.ok(Number.isInteger(brokerPid) && brokerPid > 0);
    assert.ok(attachments.every(info => info.brokerPid === brokerPid && info.brokerGeneration === 1));
    samples.get('coldAttach').push(coldAttachMs);
    launches.push(startupLaunches);
    const warm = performance.now();
    const repeated = await Promise.all(fronts.map(front => front.call('attach')));
    samples.get('warmAttach').push(performance.now() - warm);
    assert.deepEqual(repeated, attachments, 'Warm reattachment must reuse the existing broker generation');
    assert.equal(fronts.flatMap(front => front.events).filter(e => e.event === 'launch-bridge').length, startupLaunches);
  } finally {
    try { await Promise.all(fronts.map(front => front.close())); }
    finally { await fixture.close(); }
  }
}
console.log(JSON.stringify({ clients, rounds, launches, wavesMs: browserWaveStats(samples) }));
