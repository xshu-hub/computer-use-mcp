import assert from 'node:assert/strict';
import { discover, list, table, validateExtraction } from '../mcp/structured-extraction.mjs';

const incomplete = table({ columns: ['name', 'count'], rows: [['Ada', 2]] });
assert.equal(incomplete.schema_version, 1);
assert.deepEqual(incomplete.rows, [{ name: 'Ada', count: 2 }]);
assert.equal(incomplete.dataset_complete, false, 'absence of evidence must not claim completeness');
assert.equal(incomplete.row_sources.length, 1);

const complete = table({
  columns: [{ name: 'name', type: 'string' }, 'count'],
  rows: [['Ada', 2]],
  row_sources: [{ source: 'page-1', span: [10, 20] }],
  spans: [{ source: 'page-1', start: 10, end: 20 }],
  dataset_complete: true,
});
assert.equal(complete.dataset_complete, true);
assert.equal(complete.coverage.rows_covered, 1);
assert.equal(validateExtraction(complete).valid, true);

const refused = table({ columns: ['name'], rows: [['Ada']], dataset_complete: true });
assert.equal(refused.dataset_complete, false);
assert.match(refused.warnings.join(' '), /source evidence/);
assert.equal(table({ columns: ['name'], rows: [], dataset_complete: true }).dataset_complete, false);

assert.equal(discover({ tables: { people: { columns: ['name'], rows: [['Ada']] } } }).tables[0].name, 'people');
assert.equal(list([{ name: 'Ada' }])[0].name, 'table');

const collision = table({ columns: ['Price', 'Price', 'Price_2', '__proto__'], rows: [[10, 20, 30, 40]], source: 'fixture', dataset_complete: true });
assert.deepEqual(collision.rows, [{ Price: 10, Price_3: 20, Price_2: 30, ['__proto__']: 40 }]);
assert.equal(collision.columns[1].label, 'Price');
assert.deepEqual(table(collision), collision);
assert.equal(table({ columns: ['Price', 'Price'], rows: [{ Price: 10 }], source: 'fixture', dataset_complete: true }).dataset_complete, false);
const bare = { columns: ['x'], rows: [[1]], source: 'page', dataset_complete: true };
for (const flags of [{ next_offset: 1 }, { truncated: true }, { offset: 5 }, { virtualized: true },
  { total_rows: 2 }, { table_found: false }, { pagination_complete: false }, { schema_valid: false },
  { cell_alignment_valid: false }, { coverage: { external_pagination: true } }, { coverage: { loading: true } },
  { coverage: { budget_exceeded: true } }, { row_sources: [{}] }]) {
  const partial = table({ ...bare, ...flags });
  assert.equal(partial.dataset_complete, false, JSON.stringify(flags));
  assert.equal(validateExtraction({ ...partial, dataset_complete: true }).valid, false, JSON.stringify(flags));
}
const empty = table({ ...bare, rows: [], source_id: 'dom:fixture', offset: 0, total_rows: 0, table_found: true });
assert.equal(empty.dataset_complete, true);
assert.deepEqual(table(empty), empty);
assert.equal(validateExtraction(empty).valid, true);
console.log(JSON.stringify({ passed: true, uniqueColumns: true, completenessGuards: true, explicitEmpty: true }));
