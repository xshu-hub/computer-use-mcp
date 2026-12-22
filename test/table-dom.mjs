// Read real HTML tables through an isolated headless BrowserLane. Tables are
// hidden to keep the accessibility outline small even with long data cells.
import assert from 'node:assert/strict';
import http from 'node:http';
import { BrowserLane } from '../mcp/browser.mjs';
import { BidiBrowserLane, localValue, remoteValue } from '../mcp/browser-bidi.mjs';
import { readTableDom, tableDomArgs } from '../mcp/table-dom.mjs';
import { table, validateExtraction } from '../mcp/structured-extraction.mjs';
import { browserFixture } from './browser-fixture.mjs';

assert.deepEqual(tableDomArgs({}), ['table', 0, 0, 1000]);
for (const args of [{ offset: -1 }, { offset: 1.2 }, { limit: 0 }, { limit: 1001 }, { limit: '2' },
  { rowPart: -1 }, { rowPart: 128 }, { rowPart: '0' }]) {
  assert.throws(() => tableDomArgs(args), /INVALID_ARGUMENTS/);
}

// A stale or damaged fragment must not be exposed as a row or checkpoint.
const start = { source_id: 'A', offset: 0, coverage: { oversized_row: true } };
for (const last of [{ source_id: 'B' }, { offset: 1 }, { row_part: null },
  { row_part: { index: 1, count: 2, text: 'incomplete' } }]) {
  await assert.rejects(readTableDom({ exportRows: true }, async ([, , , , index]) => {
    if (index === undefined) return start;
    return { ...start, row_part: { index, count: 2, text: index ? '],[]]' : '[["abc"' }, ...(index === 1 && last) };
  }), /BROWSER_DOM_READ_FAILED/);
}

const html = `<!doctype html><meta charset="utf-8"><title>Table fixture</title><h1>Data</h1><div hidden>
  <table id="duplicates"><tr><th>Price<th>Price<tr><td>10<td>20</table>
  <table id="merged"><tr><th>Name<th>Price<tr><td rowspan="2">Book<td>10<tr><td>20</table>
  <table id="groups"><thead><tr><th rowspan="2">Name<th colspan="2">Cost<tr><th>Min<th>Max</thead>
    <tbody><tr><th scope="row">A<td colspan="2">Free<tr><td>B<td>1<td>2</tbody></table>
  <table id="outer"><tr><td>Outer<table id="inner"><tr><td>Inner</table> data<td>ok</table>
  <table id="empty"><tr><th>Total</table>
  <table id="busy" aria-busy="true"><tr><th>Total</table>
  <table id="virtual" aria-rowcount="100"><tr><th>Total<tr aria-rowindex="10"><td>25</table>
  <section><table id="paged"><tr><td>page</table><a rel="next">Next</a></section>
  <table id="ragged"><tr><th>A<th>B<tr><td>only one</table>
  <table id="blocks"><tbody><tr><td rowspan="0">A<td>1<tr><td>2</tbody><tbody><tr><td>B<td>3</tbody></table>
  <table id="thousand"><tr><th>Id<th>Value${Array.from({ length: 1001 }, (_, i) => `<tr><td>${i}<td>cell`).join('')}</table>
  <table id="long"><tr><th>Value${`<tr><td>${'中'.repeat(8000)}`.repeat(15)}</table>
  <table id="oversize"><tr><td>${'x'.repeat(256 * 1024)}</table>
  <table id="wide"><tr><td colspan="999">wide</table>
</div>`;
const site = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
});
const fixture = await browserFixture('off');
const lane = new BrowserLane({ env: fixture.env });
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const opened = await lane.run('set_value', { elementId: 'new-tab', value: `http://127.0.0.1:${site.address().port}/` }, {});
  const browserTab = opened.meta.opened.id;
  const read = async (selector, options = {}) => {
    const response = await lane.run('extract_table', { browserTab, selector, ...options }, {});
    assert.equal(response.text, undefined, 'MCP text must not duplicate extraction');
    const result = response.meta.extraction;
    assert.equal(validateExtraction(result).valid, true);
    assert.deepEqual(table(result), result, 'evidence re-normalization must preserve page metadata');
    return result;
  };
  const duplicate = await read('#duplicates');
  assert.deepEqual(duplicate.rows, [{ Price: '10', Price_2: '20' }]);
  assert.match(duplicate.warnings.join(' '), /duplicate/i);
  const merged = await read('#merged');
  assert.deepEqual(merged.rows, [{ Name: 'Book', Price: '10' }, { Name: 'Book', Price: '20' }]);
  assert.deepEqual(merged.spans, [{ row: 0, column: 0, rowspan: 2, colspan: 1 }]);
  assert.equal(merged.dataset_complete, true);
  const tail = await read('#merged', { offset: 1 });
  assert.deepEqual(tail.rows, merged.rows.slice(1));
  assert.equal(tail.row_sources[0][0].row, 1);
  assert.equal(tail.source_id, merged.source_id);
  assert.equal(tail.dataset_complete, false);

  // Exercise the actual BiDi request serializer and response decoder using
  // the same document as the CDP test. This is a transport shim, not Firefox.
  const tab = lane.tabs.get(browserTab);
  const parts = [];
  const bidi = Object.assign(Object.create(BidiBrowserLane.prototype), {
    env: fixture.env, connection: { closed: false }, describe: () => ({ id: browserTab }),
    checkLocation: () => lane.checkLocation(tab, {}),
    async send(method, params) {
      assert.equal(method, 'script.callFunction');
      assert.equal(params.target.sandbox, 'wcu-bidi');
      const args = params.arguments.map(remoteValue);
      if (args[0] === '#oversize') parts.push(args[4]);
      else assert.deepEqual(args, ['#merged', 0, 1, 1]);
      const expression = `(${params.functionDeclaration})(...${JSON.stringify(args)})`;
      const returned = await lane.send(tab, 'Runtime.evaluate', { expression, returnByValue: true });
      assert.equal(returned.exceptionDetails, undefined);
      return { type: 'success', result: localValue(returned.result.value) };
    }
  });
  const bidiResult = await bidi.runPage('extract_table', { browserTab, selector: '#merged', offset: 1, limit: 1 }, {}, tab);
  assert.deepEqual(bidiResult.meta.extraction, { ...tail, limit: 1 });
  assert.equal(bidiResult.text, undefined);
  const large = await bidi.runPage('extract_table', { browserTab, selector: '#oversize', exportRows: true }, {}, tab);
  assert.deepEqual(parts, [undefined, 0, 1, 2, 3, 4]);
  assert.equal(large.meta.extraction.rows[0].column_1, 'x'.repeat(256 * 1024));
  assert.equal(large.meta.extraction.dataset_complete, true);
  const groups = await read('#groups');
  assert.deepEqual(groups.rows, [{ Name: 'A', 'Cost / Min': 'Free', 'Cost / Max': null }, { Name: 'B', 'Cost / Min': '1', 'Cost / Max': '2' }]);
  assert.deepEqual(groups.spans, [{ row: 0, column: 1, rowspan: 1, colspan: 2 }]);
  assert.equal(groups.cell_alignment_valid, true);
  assert.deepEqual((await read('#blocks')).rows.map(row => row.column_1), ['A', 'A', 'B']);
  assert.deepEqual((await read('#outer')).rows, [{ column_1: 'Outer data', column_2: 'ok' }]);
  assert.deepEqual((await read('#inner')).rows, [{ column_1: 'Inner' }]);
  assert.equal((await read('#empty')).dataset_complete, true);
  assert.equal((await read('#busy')).dataset_complete, false);
  const missing = await read('#absent');
  assert.equal(missing.table_found, false);
  assert.equal(missing.dataset_complete, false);
  const virtual = await read('#virtual');
  assert.equal(virtual.virtualized, true);
  assert.equal(virtual.dataset_complete, false);
  const paged = await read('#paged');
  assert.equal(paged.coverage.external_pagination, true);
  assert.equal(paged.dataset_complete, false);
  const ragged = await read('#ragged');
  assert.equal(ragged.cell_alignment_valid, false);
  assert.equal(ragged.dataset_complete, false);

  const first = await read('#thousand');
  assert.equal(first.rows.length, 1000);
  assert.equal(first.next_offset, 1000);
  assert.equal(first.coverage.source_coverage, 1);
  assert.equal(first.coverage.row_coverage, 1000 / 1001);
  assert.equal(first.truncated, true);
  assert.equal(first.dataset_complete, false);
  const last = await read('#thousand', { offset: first.next_offset, limit: 10 });
  assert.equal(last.source_id, first.source_id);
  assert.equal(last.next_offset, null);
  assert.equal(last.dataset_complete, false);
  assert.deepEqual(last.rows, [{ Id: '1000', Value: 'cell' }]);
  await lane.send(lane.tabs.get(browserTab), 'Runtime.evaluate', { expression: `document.querySelector('#thousand td').textContent = 'changed'` });
  assert.notEqual((await read('#thousand', { offset: 1000 })).source_id, first.source_id, 'off-page changes invalidate the source');
  const long = await read('#long');
  assert.ok(long.next_offset > 0 && long.next_offset < 15);
  assert.equal(long.rows.length, long.next_offset);
  assert.equal(long.rows.at(-1).Value.length, 8000, 'never truncate an individual cell');
  assert.equal(long.coverage.budget_exceeded, false, 'smaller pages are recoverable');
  assert.ok(Buffer.byteLength(JSON.stringify(long)) < 256 * 1024);
  for (const selector of ['#oversize', '#wide']) {
    const stopped = await read(selector);
    assert.equal(stopped.coverage.budget_exceeded, true);
    assert.equal(stopped.next_offset, null, 'never return a cursor without progress');
    assert.equal(stopped.dataset_complete, false);
  }
  console.log(JSON.stringify({ passed: true, browser: opened.meta.opened.browser, bidiTransportShim: true, rows: first.rows.length,
    extractionBytes: Buffer.byteLength(JSON.stringify(first)), byteLimitedRows: long.rows.length, sourceChangeDetected: true }));
} finally {
  await lane.shutdown();
  await new Promise(resolve => site.close(resolve));
  await fixture.close();
}
