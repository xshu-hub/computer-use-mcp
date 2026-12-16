import assert from 'node:assert/strict';

// A PID can be reused immediately after a clean shutdown or a crash.
// Bind the frontend's report to the live process and its ready descriptor.
export function assertBrokerProcess(frontend, descriptor, observed, previous) {
  assert.ok(Number.isSafeInteger(descriptor.pid) && descriptor.pid > 0);
  assert.ok(typeof descriptor.processStarted === 'string' && descriptor.processStarted.length);
  assert.ok(typeof descriptor.pidNs === 'string' && descriptor.pidNs.length);
  assert.equal(frontend.brokerPid, descriptor.pid);
  assert.equal(frontend.brokerGeneration, descriptor.brokerGeneration);
  assert.equal(frontend.pidNs, descriptor.pidNs);
  assert.equal(frontend.processStarted, descriptor.processStarted);
  assert.equal(observed.state, 'alive');
  assert.equal(observed.pidNs, descriptor.pidNs);
  assert.equal(observed.processStarted, descriptor.processStarted);
  if (previous) {
    assert.equal(descriptor.brokerGeneration, previous.brokerGeneration + 1);
    assert.equal(descriptor.pidNs, previous.pidNs);
    assert.ok(descriptor.pid !== previous.pid || descriptor.processStarted !== previous.processStarted,
      'A new generation must have a different process identity');
  }
}
