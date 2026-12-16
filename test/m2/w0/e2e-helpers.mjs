import assert from 'node:assert/strict';
import { withStandaloneSession } from '../../e2e/helpers.mjs';
import { capabilityMetrics } from '../../e2e/concurrency-harness.mjs';

// Reject incomplete or repeated cases even if the checker sets passed=true.
const contract = {
  passed: true, covered: 309, total: 309, tools: 26, browserSessionTools: 20, settings: 47,
  configPaths: 92, concurrencyOverrides: 15, startupModes: 10, behaviorChecks: 12,
};
assert.equal(capabilityMetrics(contract).behaviorChecks, 12);
for (const key of ['covered', 'browserSessionTools', 'configPaths', 'behaviorChecks']) {
  assert.throws(() => capabilityMetrics({ ...contract, [key]: contract[key] - 1 }));
}
const results = Array.from({ length: 18 }, (_, index) => ({ case: String(index), rejected: true, error: 'invalid' }));
const negativeCheck = cases => capabilityMetrics({
  passed: true, negativeCases: cases.length, results: cases,
}, { negatives: true });
assert.equal(negativeCheck(results).negativeCases, 18);
assert.throws(() => negativeCheck(results.slice(1)));
assert.throws(() => negativeCheck([...results.slice(1), results.at(-1)]));
assert.throws(() => negativeCheck([{ ...results[0], rejected: false }, ...results.slice(1)]));

await withStandaloneSession({ env: { WCU_TEST_LEGACY_BACKEND: '1', WCU_COMPUTER_USE_ENABLED: '0' } }, async session => {
  assert.equal((await session.control('session.status')).computerUse, false);
  const resources = await session.client.request('resources/list');
  assert.equal(resources.resources.filter(item => item.uri.includes('://wiki/')).length, 6);
  const result = await session.client.call('windows_computer_use_wait', { milliseconds: 1 });
  assert.equal(JSON.parse(result.content[0].text).milliseconds, 1);
});
console.log('PASS common E2E fixture opens stdio and same-user control, reads resources and completes a local call');
