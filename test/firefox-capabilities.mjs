import assert from 'node:assert/strict';
import {
  FIREFOX_CAPABILITY_MATRIX_VERSION,
  FIREFOX_CAPABILITY_STATUS,
  capabilityMatrixSummary,
  createFirefoxCapabilityMatrix,
} from '../mcp/firefox-capabilities.mjs';

const { VERIFIED, DEGRADED, UNSUPPORTED, UNKNOWN } = FIREFOX_CAPABILITY_STATUS;

const pending = createFirefoxCapabilityMatrix({
  configuredEndpoint: false,
  keptProfile: false,
  probed: false,
});
assert.equal(pending.version, FIREFOX_CAPABILITY_MATRIX_VERSION);
assert.equal(pending.detected, false);
assert.equal(pending.overall, DEGRADED, 'visible-launch safety is a known degradation before probing');
assert.equal(pending.capabilities.perTabConcurrency.status, UNKNOWN);
assert.equal(pending.capabilities.userContextIsolation.status, UNKNOWN);
assert.equal(pending.capabilities.inputIsolation.status, DEGRADED);
assert.equal(pending.capabilities.visibleLaunch.status, UNSUPPORTED);
assert.ok(pending.safeFallbacks.includes('serialize page operations by session'));

const verified = createFirefoxCapabilityMatrix({
  probed: true,
  majorVersion: 128,
  perTabConcurrency: true,
  concurrentProbePassed: true,
  userContextApiSupported: true,
  userContext: true,
  userContextVerified: true,
  inputIsolation: true,
  processFallbackAvailable: true,
  serialScope: { pageOps: 'tab', inputOps: 'tab', storageIsolation: 'user-context' },
});
assert.equal(verified.detected, true);
assert.equal(verified.capabilities.bidiSession.status, VERIFIED);
assert.equal(verified.capabilities.perTabConcurrency.status, VERIFIED);
assert.equal(verified.capabilities.userContextIsolation.status, VERIFIED);
assert.equal(verified.capabilities.inputIsolation.status, VERIFIED);
assert.equal(verified.capabilities.processFallback.status, VERIFIED);
assert.equal(verified.serialScope.storageIsolation, 'user-context');
assert.ok(verified.verified.includes('perTabConcurrency'));
assert.ok(verified.unsupported.includes('visibleLaunch'));

const external = createFirefoxCapabilityMatrix({
  probed: true,
  configuredEndpoint: true,
  majorVersion: 120,
  concurrentProbePassed: false,
  userContextApiSupported: false,
  userContext: false,
  userContextVerified: true,
  processFallbackAvailable: false,
  degradations: ['external_endpoint_single_session', 'legacy_gecko_version'],
  serialScope: { pageOps: 'session', storageIsolation: 'shared-external-endpoint' },
});
assert.equal(external.capabilities.userContextIsolation.status, UNSUPPORTED);
assert.equal(external.capabilities.processFallback.status, UNSUPPORTED);
assert.equal(external.capabilities.perTabConcurrency.status, DEGRADED);
assert.equal(external.capabilities.processFallback.fallback, 'keep the external session shared and report the limitation');
assert.ok(external.unsupported.includes('processFallback'));
assert.ok(external.degraded.includes('perTabConcurrency'));

const summary = capabilityMatrixSummary(external);
assert.deepEqual(summary.unsupported, external.unsupported);
assert.deepEqual(summary.degraded, external.degraded);
assert.deepEqual(summary.verified, external.verified);
summary.unsupported.push('caller-mutation');
assert.notEqual(external.unsupported.at(-1), 'caller-mutation', 'summary returns copied arrays');

console.log('PASS Firefox capability/degraded matrix');
