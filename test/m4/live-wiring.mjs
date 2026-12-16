import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { runM2Gates } from '../m2-gates.mjs';
import { runM3Gates } from '../m3-gates.mjs';
import { executeTieredGate, parseCommonGateArgs, TIERS } from '../m2/integration/gate-lib.mjs';
import { auditLiveGates, bindLiveGate } from '../live/registry.mjs';
import { evidenceTemplate, verifyEvidence } from '../live/evidence.mjs';

const expected = [
  'M2-LIVE-BROWSER', 'M2-LIVE-CLIENTS', 'M2-LIVE-DESKTOP', 'M2-LIVE-VISION', 'M2-LIVE-COEXIST',
  'M3-LIVE-NATIVE', 'M3-LIVE-BIDI', 'M3-LIVE-OPS', 'M3-LIVE-LEARNING',
].sort();
const ids = [];
const dir = await mkdtemp(path.join(os.tmpdir(), 'wcu-wiring-contract-'));
const live = process.env.WCU_RUN_LIVE_DESKTOP;
try {
  process.env.WCU_RUN_LIVE_DESKTOP = '0';
  const preview = spawnSync(process.execPath, [path.join(import.meta.dirname, '../live/native-overlay.mjs')],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(preview.status, 1);
  assert.match(preview.stderr, /Requires an authorized exclusive Windows desktop/);
  for (const run of [runM2Gates, runM3Gates]) {
    const report = await run({ tier: TIERS.LIVE_AUTHORIZED, strict: true });
    assert.equal(report.liveInventory.length, run === runM2Gates ? 5 : 4);
    for (const item of report.liveInventory) {
      ids.push(item.id);
      assert.ok(item.implemented && !item.executionRequested && item.status === 'SKIP');
      assert.equal(report.cases.find(row => row.id === item.id).skipCategory, 'not-authorized');
    }
  }
  assert.deepEqual(ids.sort(), expected);
  const gates = ids.map(id => bindLiveGate({ id, tier: TIERS.LIVE_AUTHORIZED }));
  const inventory = auditLiveGates(gates);
  assert.throws(() => parseCommonGateArgs(['--gate=' + ids[0], '--gate', ids[1]]), /one --gate/);
  assert.throws(() => parseCommonGateArgs(['--evidence=input.json']), /requires/);
  assert.throws(() => auditLiveGates([...gates, gates[0]]), /INVENTORY/);
  for (const gate of gates) {
    const { id } = gate;
    const authorized = { liveDesktopEnabled: true, gateFilter: id };
    assert.throws(() => auditLiveGates(gates.filter(item => item !== gate)), /INVENTORY/);
    const stub = { ...gate, run: async () => ({ status: 'PENDING_WIRING' }) };
    assert.throws(() => auditLiveGates(gates.map(item => item === gate ? stub : item)), /UNWIRED/);
    assert.equal((await executeTieredGate(stub, authorized)).status, 'FAIL');
    const skipped = await executeTieredGate(gate, { liveDesktopEnabled: true });
    assert.equal(skipped.status, 'SKIP');
    assert.equal(skipped.executionRequested, false);
    if (id === 'M3-LIVE-BIDI') continue;
    const missing = await executeTieredGate(gate, authorized);
    assert.equal(missing.status, 'FAIL');
    assert.match(missing.error, /missing --evidence/);

    // Validator unit fixtures only. Never send generated evidence to a live gate.
    const candidateGitSha = 'a'.repeat(40);
    const evidence = path.join(dir, 'unit.json');
    const attachment = path.join(dir, 'run.log');
    const file = 'synthetic schema test, never for acceptance: ' + id;
    const form = evidenceTemplate(id, candidateGitSha);
    const validate = async () => {
      await writeFile(evidence, JSON.stringify(form));
      return verifyEvidence(id, { evidence, candidateGitSha });
    };
    await assert.rejects(validate, /missing time/);
    Object.assign(form, { recordedAt: new Date().toISOString(), operator: 'fixture', environment: 'unit test',
      exclusiveSession: true, cleanupVerified: true });
    await assert.rejects(validate, /requires/);
    await writeFile(attachment, file);
    form.artifacts['run.log'] = createHash('sha256').update(file).digest('hex');
    for (const item of Object.values(form.checks)) {
      const rule = item.expected;
      item.observed = rule.equals ?? (rule.description ? 'unit observation' : rule.min ?? rule.max);
      item.artifact = 'run.log';
    }
    assert.equal((await validate()).metrics.observations, Object.keys(form.checks).length);
    form.candidateGitSha = 'b'.repeat(40);
    await assert.rejects(validate, /candidate mismatch/);
    form.candidateGitSha = candidateGitSha;
    const first = Object.values(form.checks)[0];
    first.artifact = '../run.log';
    await assert.rejects(validate, /attachment/);
    first.artifact = 'run.log';
    if (id === 'M2-LIVE-DESKTOP') {
      for (const [key, value] of [['windowsEsc.stopP95Ms', 150.01], ['soakSeconds', 1799], ['orphanContexts', 1],
        ['backgroundP95IncreasePercent', 15.01], ['wsl2Mv3.warmSamples', 29]]) {
        const item = form.checks[key], prev = item.observed;
        item.observed = value;
        item.expected = { equals: value }; // changing the form cannot change the acceptance rule
        await assert.rejects(validate, /requires/);
        item.observed = prev;
      }
    }
    await writeFile(attachment, file + ' tampered');
    await assert.rejects(validate, /digest mismatch/);
    await rm(attachment);
    await assert.rejects(validate, /ENOENT/);
    await writeFile(attachment, '');
    await assert.rejects(validate, /attachment size/);
    await rm(attachment);
    await link(evidence, attachment);
    await assert.rejects(validate, /attachment is the manifest itself/);
    await rm(attachment);
  }
  console.log(JSON.stringify({ test: 'm4-live-wiring', liveExecuted: false, inventory }));
} finally {
  if (live === undefined) delete process.env.WCU_RUN_LIVE_DESKTOP;
  else process.env.WCU_RUN_LIVE_DESKTOP = live;
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
