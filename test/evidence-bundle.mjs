import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEvidenceBundle, readEvidenceBundle, sha256, toCsv, writeEvidenceBundle } from '../mcp/evidence-bundle.mjs';

const extraction = {
  columns: ['name', 'note'],
  rows: [['Ada', 'quoted, text']],
  row_sources: [{ source: 'fixture' }],
  dataset_complete: true,
};
const bundle = createEvidenceBundle(extraction);
assert.match(bundle.csv, /"quoted, text"/);
assert.equal(bundle.metadata.sha256, sha256(bundle.csv));

const strings = ['=2+2', '+1', '-SUM(A1)', '@x', '\ttext', '\rtext', '\ntext', '\uFEFF =1', '  ＝a', '\u200B+test'];
for (const value of strings) {
  const protectedCell = createEvidenceBundle({ columns: ['@name'], rows: [[value]] });
  assert.equal(protectedCell.extraction.rows[0]['@name'], value);
  assert.match(protectedCell.csv, /^'@name\r\n"?'/);
}
assert.equal(toCsv({ columns: ['n', 's'], rows: [{ n: -42, s: 'hello, "world"' }] }), 'n,s\r\n-42,"hello, ""world"""\r\n');
assert.equal(toCsv({ columns: ['n', 'n'], rows: [[-42, '=value']] }), "n,n_2\r\n-42,'=value\r\n");

function page(offset, overrides = {}) {
  return {
    columns: ['item'], rows: [[`row-${offset}`]], row_sources: [{ source: 'fixture', row: offset }],
    spans: [{ row: 0, rowspan: 3 }], table_found: true, source_id: 'fixture-v1',
    total_rows: 3, offset, limit: 1, next_offset: offset < 2 ? offset + 1 : null,
    truncated: true, pagination_complete: false, dataset_complete: false, ...overrides,
  };
}

async function verifyCreation(root) {
  const destination = path.join(root, 'bundle');
  const written = await writeEvidenceBundle(destination, extraction);
  const loaded = await readEvidenceBundle(destination);
  assert.equal(loaded.metadata.sha256, written.metadata.sha256);
  assert.equal(loaded.extraction.dataset_complete, true);
  assert.equal(await readFile(path.join(destination, 'data.csv'), 'utf8'), bundle.csv);
  assert.equal(written.nextOffset, null);
  await assert.rejects(writeEvidenceBundle(destination, page(0)), /EVIDENCE_EXISTS/);
  assert.deepEqual(await readEvidenceBundle(destination), loaded);
  const empty = path.join(root, 'empty');
  await mkdir(empty);
  await assert.rejects(writeEvidenceBundle(empty, extraction), /EVIDENCE_EXISTS/);
  assert.deepEqual(await readdir(empty), []);
  const race = path.join(root, 'race');
  const starts = await Promise.allSettled([writeEvidenceBundle(race, bundle), writeEvidenceBundle({ outputDir: race, extraction })]);
  assert.equal(starts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal((await readEvidenceBundle(race)).csv, bundle.csv);
  const unsafe = path.join(root, 'unsafe');
  await assert.rejects(writeEvidenceBundle(unsafe, { ...bundle, files: { '../outside': 'x' } }), /Unexpected bundle files/);
  await assert.rejects(writeEvidenceBundle(unsafe, { extraction, csv: '=1' }), /CSV does not match/);
  const link = path.join(root, 'link');
  await symlink(empty, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(writeEvidenceBundle(path.join(link, 'bundle'), extraction), /directory/);
  assert.deepEqual(await readdir(empty), []);
  const manifest = structuredClone(written.manifest);
  delete manifest.files['data.csv'];
  await writeFile(path.join(destination, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(readEvidenceBundle(destination), /Unexpected manifest/);
  manifest.files['../outside'] = written.manifest.files['data.csv'];
  await writeFile(path.join(destination, 'manifest.json'), JSON.stringify(manifest));
  await assert.rejects(readEvidenceBundle(destination), /Unexpected manifest/);
  await writeFile(path.join(destination, 'manifest.json'), JSON.stringify({ ...written.manifest, dataset_complete: false }));
  await assert.rejects(readEvidenceBundle(destination), /Inconsistent evidence/);
}

async function verifyResume(root) {
  const target = path.join(root, 'paged');
  const scope = { browserSession: 'alpha', tab: 'orders' };
  const start = await writeEvidenceBundle(target, { extraction: page(0), metadata: { job: 'orders' }, scope });
  assert.equal(start.nextOffset, 1);
  assert.equal((await readEvidenceBundle(start.path)).extraction.dataset_complete, false);
  assert.equal((await readdir(root)).includes('paged'), false);
  await assert.rejects(writeEvidenceBundle(target, { extraction: page(0) }), /EVIDENCE_EXISTS/);
  const next = { extraction: page(1), offset: 1, checkpoint: start.checkpoint, scope };
  for (const changed of [
    { scope: { ...scope, browserSession: 'beta' } }, { offset: 2 }, { checkpoint: undefined }, { checkpoint: '../bad' },
    { metadata: { job: 'changed' } }, { extraction: page(1, { source_id: 'fixture-v2' }) },
    { extraction: page(1, { columns: ['changed'] }) }, { extraction: page(1, { total_rows: 4 }) },
    { extraction: page(1, { next_offset: 1 }) }, { extraction: page(1, { next_offset: null }) },
  ]) await assert.rejects(writeEvidenceBundle(target, { ...next, ...changed }), /EVIDENCE_INVALID/);
  const contenders = await Promise.allSettled([writeEvidenceBundle(target, next), writeEvidenceBundle(target, next)]);
  assert.equal(contenders.filter(result => result.status === 'fulfilled').length, 1);
  const saved = contenders.find(result => result.status === 'fulfilled').value;
  assert.equal(saved.nextOffset, 2);
  await assert.rejects(writeEvidenceBundle(target, next), /EVIDENCE_EXISTS/);
  const last = { extraction: page(2), checkpoint: saved.checkpoint, offset: 2, scope };
  await mkdir(target);
  await writeFile(path.join(target, 'keep'), 'external');
  await assert.rejects(writeEvidenceBundle(target, last), /EVIDENCE_EXISTS/);
  assert.equal(await readFile(path.join(target, 'keep'), 'utf8'), 'external');
  await rm(target, { recursive: true });
  await assert.rejects(writeEvidenceBundle(target, { ...last, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const controller = new AbortController();
  const pending = writeEvidenceBundle(target, { ...last, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(writeEvidenceBundle(target, { ...last, extraction: page(2, { coverage: { scope: 'dom_table' },
    row_sources: [{ source: 'fixture', row: 1 }] }) }), /DOM row source/);
  const firstCsv = path.join(start.path, 'data.csv');
  const original = await readFile(firstCsv);
  await writeFile(firstCsv, 'changed');
  await assert.rejects(writeEvidenceBundle(target, last), /hash mismatch/);
  await writeFile(firstCsv, original);
  const result = await writeEvidenceBundle(target, last);
  assert.equal(result.path, target);
  assert.equal(result.checkpoint, null);
  assert.equal(result.nextOffset, null);
  const complete = await readEvidenceBundle(target);
  assert.equal(complete.metadata.job, 'orders');
  assert.equal(complete.manifest.dataset_complete, true);
  assert.equal(complete.metadata.row_count, 3);
  assert.equal(complete.extraction.coverage.rows_covered, 3);
  assert.deepEqual(complete.extraction.row_sources.map(items => items[0].row), [0, 1, 2]);
  assert.equal(complete.extraction.spans.length, 1);
  assert.equal(complete.csv, 'item\r\nrow-0\r\nrow-1\r\nrow-2\r\n');
  await assert.rejects(writeEvidenceBundle(target, last), /EVIDENCE_EXISTS/);
  assert.equal((await readdir(root)).some(name => name.endsWith('.partial') || name.startsWith('.evidence-')), false);
}

const root = await mkdtemp(path.join(os.tmpdir(), 'structured-evidence-'));
try {
  await verifyCreation(root);
  await verifyResume(root);
  for (const [index, flags] of [{ coverage: { external_pagination: true } }, { row_sources: [] },
    { virtualized: true }, { coverage: { budget_exceeded: true } }, { coverage: { loading: true } }, { cell_alignment_valid: false }].entries()) {
    const target = path.join(root, `incomplete-${index}`);
    const first = await writeEvidenceBundle(target, page(0));
    const middle = await writeEvidenceBundle(target, { extraction: page(1, flags), checkpoint: first.checkpoint });
    const last = await writeEvidenceBundle(target, { extraction: page(2), checkpoint: middle.checkpoint });
    assert.equal(last.manifest.dataset_complete, false);
  }
  console.log(JSON.stringify({ passed: true, sha256: bundle.metadata.sha256, files: Object.keys(bundle.files).length,
    checkpoint: true, concurrentWriters: true, integrity: true, formulaSafety: true }));
} finally {
  await rm(root, { recursive: true, force: true });
}
