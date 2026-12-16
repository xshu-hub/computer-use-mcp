import { manualRequirements } from './requirements.mjs';
import { verifyEvidence } from './evidence.mjs';
import { runLiveBidi } from './bidi.mjs';

const handlers = Object.freeze({
  ...Object.fromEntries(Object.keys(manualRequirements).map(id => [id, context => verifyEvidence(id, context)])),
  'M3-LIVE-BIDI': async () => ({ status: 'PASS', metrics: { mode: 'automated', ...await runLiveBidi() } }),
});

// Check the actual bound function before any opt-in skip. Merely declaring a
// gate or supplying a stub with a plausible name does not count as wiring.
export function inspectWiring(id, handler) {
  const expected = handlers[id];
  const requirements = manualRequirements[id];
  const implemented = typeof expected === 'function' && handler === expected &&
    (requirements ? Object.keys(requirements).length > 0 : id === 'M3-LIVE-BIDI' && typeof runLiveBidi === 'function');
  return {
    implemented, mode: requirements ? 'manual-review' : 'automated',
    source: requirements ? 'test/live/evidence.mjs' : 'test/live/bidi.mjs',
    ...(requirements ? { observations: Object.keys(requirements).length } : {}),
  };
}

export function bindLiveGate(gate) {
  const run = handlers[gate.id];
  return { ...gate, run, inspect() { return inspectWiring(this.id, this.run); } };
}

export function auditLiveGates(gates) {
  const ids = new Set(gates.map(gate => gate.id));
  if (ids.size !== gates.length || ids.size !== Object.keys(handlers).length ||
      Object.keys(handlers).some(id => !ids.has(id))) throw Error('LIVE_GATE_INVENTORY: missing, duplicate or unknown gate');
  return gates.map(({ id, run }) => {
    const wiring = inspectWiring(id, run);
    if (!wiring.implemented) throw Error('LIVE_GATE_UNWIRED: ' + id);
    return { id, ...wiring };
  });
}
