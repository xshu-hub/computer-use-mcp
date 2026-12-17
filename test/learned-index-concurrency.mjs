// Offline regression checks. Observe only this fixture's files, and restore
// built-in bindings before the caller starts any other integration tests.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { appForUrl, saveNote } from '../mcp/experience.mjs';
import {
  readOrRebuildLearnedIndex, recallForAppSession, syncLearnedIndex, verifyCandidatesAgainstSources
} from '../mcp/learned-index.mjs';
import { deleteCase, saveCase, updateWorkflowMeta } from '../mcp/test-cases.mjs';

export async function checkLearnedIndexConcurrency(root) {
  const env = {
    WCU_EXPERIENCE_DIR: path.join(root, 'experience'),
    WCU_TEST_CASE_DIR: path.join(root, 'cases'),
    WCU_LEARNED_INDEX_FILE: path.join(root, 'index.json')
  };
  const file = env.WCU_LEARNED_INDEX_FILE;
  const size = 30;
  const site = i => appForUrl('https://site' + i + '.example.test');
  const seed = i => saveNote(site(i), { text: 'Select menu item ' + i + '.' }, env);
  const read = (source = env) => readOrRebuildLearnedIndex(source, { persist: false });
  const recall = i => recallForAppSession({ learningMode: 'auto', appKey: site(i).key, env, persist: false });
  const sync = () => syncLearnedIndex(env);
  const batch = (n, run) => Promise.all(Array.from({ length: n }, () => run()));
  for (let i = 0; i < size; i++) await seed(i);

  const original = { readFile: fs.readFile, open: fs.open, rename: fs.rename };
  const disk = () => original.readFile(file, 'utf8');
  const fail = code => { throw Object.assign(new Error('Simulated unavailable source'), { code }); };
  let stats, fault, active = 0;
  const reset = () => {
    assert.equal(active, 0, 'a failed scan must drain its outstanding reads');
    stats = { peak: 0, hashes: 0, apps: 0, cases: 0, index: 0, writes: 0 };
    fault = undefined;
  };
  async function observe(kind, operation) {
    stats[kind]++;
    stats.peak = Math.max(stats.peak, ++active);
    try {
      if (fault) await fault(kind);
      return await operation();
    } finally {
      active--;
    }
  }
  reset();
  try {
    fs.readFile = (name, ...args) => {
      const readFile = () => original.readFile(name, ...args);
      if (name === file) return observe('index', readFile);
      if (typeof name !== 'string' || !name.startsWith(root + path.sep)) return readFile();
      if (!args.length) return observe('hashes', readFile);
      if (name.endsWith('.json')) return observe('apps', readFile);
      return readFile();
    };
    fs.open = (name, ...args) => {
      const open = () => original.open(name, ...args);
      return typeof name === 'string' && name.startsWith(root + path.sep) && name.endsWith('.md') && args[0] === 'r'
        ? observe('cases', open) : open();
    };
    fs.rename = (from, to) => {
      if (to === file) stats.writes++;
      return original.rename(from, to);
    };
    syncBuiltinESMExports();

    const cold = await batch(8, read);
    assert.equal(stats.hashes, size * 2);
    assert.equal(stats.apps, size);
    assert.equal(stats.writes, 0);
    assert.ok(stats.peak <= 8);
    cold[0].entries[0].appKeys.length = 0;
    assert.equal(cold[1].entries[0].appKeys.length, 1, 'coalesced readers must not share mutable state');

    reset();
    await batch(4, sync);
    assert.equal(stats.hashes, size * 4);
    assert.equal(stats.apps, size);
    assert.equal(stats.writes, 1);
    const changed = stats;
    reset();
    await batch(4, sync);
    assert.equal(stats.writes, 0, 'unchanged sources must not rewrite the index');
    reset();
    const misses = await batch(8, () => recall(size));
    assert.ok(misses.every(result => !result.candidates.length));
    assert.equal(stats.index, 1);
    assert.equal(stats.hashes, size);
    assert.ok(stats.peak <= 8);
    const warm = stats;

    // A later caller cannot inherit the first caller's negative result when
    // the source changed after its fingerprint but before reading the index.
    reset();
    let late;
    fault = async kind => {
      if (kind !== 'index') return;
      fault = undefined;
      await seed(size);
      late = recall(size);
    };
    await recall(size);
    assert.equal((await late).candidates.length, 1);

    const other = { ...env, WCU_EXPERIENCE_DIR: path.join(root, 'other') };
    const [full, empty] = await Promise.all([read(), read(other)]);
    assert.equal(full.entries.length, size + 1);
    assert.equal(empty.entries.length, 0, 'sharing an index path must not merge different sources');
    const [peek, saved] = await Promise.all([read(), sync()]);
    assert.deepEqual(peek.entries, saved.entries);
    assert.equal(JSON.parse(await disk()).entries.length, size + 1);

    // A one-off app read failure previously published a partial index with
    // the full source stamp. Persistent errors must leave the last file alone.
    for (const code of ['EBUSY', 'ENOENT']) {
      reset();
      fault = kind => {
        if (kind !== 'apps') return;
        fault = undefined;
        fail(code);
      };
      assert.equal((await sync()).entries.length, size + 1);
      assert.ok(stats.apps > size + 1, 'the failed inventory must be retried');
      assert.equal((await recall(0)).candidates.length, 1);
    }
    const healthy = await disk();
    await seed(size + 1);
    for (const failedRead of ['hashes', 'apps']) {
      reset();
      fault = kind => { if (kind === failedRead) fail('EBUSY'); };
      const unavailable = await syncLearnedIndex(env, { maxAttempts: 2 });
      assert.deepEqual(unavailable.entries, []);
      assert.equal(stats.writes, 0);
      assert.equal(await disk(), healthy);
    }
    reset();
    assert.equal((await recall(size + 1)).candidates.length, 1);
    const current = await sync();
    await fs.writeFile(file, JSON.stringify({ ...current, version: 2, entries: [] }));
    assert.equal((await readOrRebuildLearnedIndex(env)).entries.length, size + 2);

    const titles = ['Plain title', 'Title {{template}}', 'Long title ' + 'a'.repeat(130)];
    for (const name of titles) {
      await saveCase({
        version: 1, name, target: { kind: 'window', key: 'a'.repeat(64) },
        steps: [{ action: 'expectText', name: 'Private step text' }]
      }, true, env);
    }
    // Malformed definitions stay skippable. A read error on a valid one is
    // different: never commit the remaining two workflows as a complete scan.
    await fs.writeFile(path.join(env.WCU_TEST_CASE_DIR, 'case-broken-' + 'f'.repeat(64) + '.md'), 'invalid');
    for (const code of ['EBUSY', 'ENOENT']) {
      reset();
      fault = kind => { if (kind === 'cases') fail(code); };
      assert.deepEqual((await syncLearnedIndex(env, { maxAttempts: 2 })).entries, []);
      assert.equal(stats.writes, 0);
    }
    reset();
    const index = await sync();
    const workflows = index.entries.filter(entry => entry.kind === 'workflow');
    assert.equal(workflows.length, 3);
    assert.equal(stats.cases, 4);
    assert.deepEqual((await read(other)).entries, workflows, 'missing app directory must not hide workflows');
    const raw = await disk();
    assert.ok(!raw.includes(titles[1]) && !raw.includes(titles[2]) && !raw.includes('Private step text'));
    const plain = workflows.find(item => item.name === titles[0]);
    const escaped = workflows.filter(item => item !== plain);
    const verify = items => verifyCandidatesAgainstSources(items, { learningMode: 'auto', env });
    reset();
    assert.deepEqual(await verify([plain]), [plain]);
    assert.equal(stats.cases, 1, 'an unchanged title needs only one source file');
    assert.deepEqual(await verify(escaped), escaped, 'sanitized and truncated titles must still resolve by id');
    await updateWorkflowMeta(titles[0], { disabled: true }, env);
    assert.deepEqual(await verify([plain]), []);
    await updateWorkflowMeta(titles[0], { disabled: false }, env);
    const [enabled] = await verify([plain]);
    assert.equal(enabled.id, plain.id);
    assert.ok(enabled.enabled && enabled.updatedAt, 'refresh metadata from the re-enabled source');
    await deleteCase(titles[0], {}, env);
    assert.deepEqual(await verify([plain]), []);
    await deleteCase(titles[1], {}, env);
    assert.equal((await verify(escaped)).length, 1);
    return { apps: size, warmMissBatch: warm, syncBatch: changed };
  } finally {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  }
}
