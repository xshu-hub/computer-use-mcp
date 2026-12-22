// Real MCP, isolated local site and headless profile. Exercise the same DOM
// reader used by both extract_table and the persisted evidence_bundle.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { browserFixture } from './browser-fixture.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const cases = [
  ['direct', '<button aria-label="对照组翻页">下一页</button>', true],
  ['wrapped', '<div><button>下一页</button></div>', true],
  ['next', '<div><button>Next</button></div>', true],
  ['previous', '<div><button>Previous</button></div>', true],
  ['title', '<div><button title="Next page" aria-label="Flip">›</button></div>', true],
  ['deep', '<div><div><a href="#p2"><span>Next page</span></a></div></div>', true],
  ['aria', '<div><button aria-label="Previous page">‹</button></div>', true],
  ['unrelated', '<p>下一页</p>', false],
  ['other', '<div><button aria-controls="different">Next page</button></div>', false],
  ['another-table', '<div><table><tr><td><button>下一页</button></table></div>', false],
  ['wizard', '<form><button>Next</button></form>', false],
  ['carousel', '<div aria-roledescription="carousel"><button>Next</button></div>', false],
  ['css-hidden', '<div style="display:none"><button>Next page</button></div>', false],
  ['hidden', '<div hidden><button>Next page</button></div>', false],
];
const html = `<!doctype html><meta charset="utf-8"><title>Table controls</title>
  <button onclick="document.querySelector('#private').value='sentinel-modified'">Change private</button>
  <section><table id="editable"><tr><th>Amount<th>Status
    <tr><td><input aria-label="Amount" value="153.52"><td><select><option>Draft</option><option selected>Paid</option></select>
    <tr><td>20<td>Paid</table></section>
  <section><table id="fields"><tr><th>Notes<th>Choice<th>Check<th>Radio<th>Mixed<th>Qty
    <tr><td><textarea id="note">original</textarea>
    <td><select multiple><option selected label="One">A</option><option>B</option><option selected>Three</option></select>
    <td><input type="checkbox" checked><td><input type="radio"><td><input type="checkbox" id="mixed">
    <td>before<input type="number" value="0">after</table></section>
  <section><table id="redactions"><tr><th>Value
    <tr><td>Public<input type="hidden" value="sentinel-hidden">
    <tr><td><input id="private" type="password" value="sentinel-password">
    <tr><td><textarea autocomplete="one-time-code">sentinel-otp</textarea>
    <tr><td><select autocomplete="cc-number"><option>sentinel-card</option></select>
    <tr><td><textarea style="display:none">sentinel-css</textarea>
    <tr><td><div hidden><input value="sentinel-parent"></div>
    <tr><td><input aria-labelledby="pin" value="sentinel-aria">
    <tr><td><input name="apiKey" value="sentinel-name"></table><span id="pin">PIN</span></section>
  ${cases.map(([id, button]) => `<section><table id="${id}"><tr><td>1</table>${button}</section>`).join('')}
  <script>document.querySelector('#note').value='edited\\nline 2';document.querySelector('#mixed').indeterminate=true;</script>`;

async function exercise(mode, url) {
  const fixture = await browserFixture(mode, { WCU_COMPUTER_USE_ENABLED: '0',
    WCU_BROWSER_APP: process.env.WCU_TEST_CHROMIUM_APP || 'chrome' });
  const client = new McpTestClient(process.execPath, [path.resolve(import.meta.dirname, '../mcp/server.mjs')], { env: fixture.env });
  const call = async (tool, args, failure) => {
    const res = await client.call(tool, args);
    const text = res.content[0].text;
    if (failure) {
      assert.equal(res.isError, true);
      assert.match(text, failure);
      return;
    }
    assert.notEqual(res.isError, true, `${mode} ${tool} ${text.slice(0, 160)}`);
    return JSON.parse(text.split('\n')[0]);
  };
  try {
    await client.init();
    const { opened } = await call('set_value', { browserSession: 'controls', elementId: 'agent:new-tab', value: url });
    const browserTab = opened.id;
    const extract = async (selector, offset = 0) => (await call('extract_table', { browserTab, selector, offset })).extraction;
    const control = async query => (await call('find', { browserTab, query })).results[0].id;
    const before = await extract('#editable');
    assert.deepEqual(before.rows[0], { Amount: '153.52', Status: 'Paid' });
    const args = { browserTab, selector: '#editable', limit: 1, name: 'before' };
    const first = await call('evidence_bundle', args);
    assert.equal(first.next_offset, 1);
    const input = (await call('find', { browserTab, query: 'Amount', controlType: 'Edit' })).results[0].id;
    await call('set_value', { elementId: input, value: '246.80' });
    assert.notEqual((await extract('#editable', 1)).source_id, before.source_id, 'off-page edit invalidates source');
    await call('evidence_bundle', { ...args, checkpoint: first.checkpoint, offset: 1 }, /EVIDENCE_INVALID/);
    const after = await call('evidence_bundle', { browserTab, selector: '#editable', name: 'after' });
    assert.equal(after.bundle.manifest.dataset_complete, true);
    assert.equal(await readFile(path.join(after.bundle.path, 'data.csv'), 'utf8'), 'Amount,Status\r\n246.80,Paid\r\n20,Paid\r\n');
    const fields = await extract('#fields');
    assert.deepEqual(fields.rows[0], { Notes: 'edited\nline 2', Choice: 'One, Three', Check: 'checked', Radio: 'unchecked', Mixed: 'mixed', Qty: 'before 0 after' });
    assert.equal(fields.dataset_complete, true);
    const redacted = await extract('#redactions');
    assert.doesNotMatch(JSON.stringify(redacted), /sentinel/);
    assert.equal(redacted.dataset_complete, false);
    assert.equal(redacted.schema_valid, false);
    assert.match(redacted.warnings.join(' '), /omitted/);
    await call('click', { elementId: await control('Change private') });
    assert.equal((await extract('#redactions')).source_id, redacted.source_id, 'protected values must not affect the fingerprint');
    const guarded = { browserTab, selector: '#redactions', name: 'guarded', limit: 4 };
    const part = await call('evidence_bundle', guarded);
    const final = await call('evidence_bundle', { ...guarded, checkpoint: part.checkpoint, offset: part.next_offset });
    assert.equal(final.committed, true);
    assert.equal(final.bundle.manifest.dataset_complete, false);
    for (const file of ['data.csv', 'extraction.json']) {
      const contents = await readFile(path.join(final.bundle.path, file), 'utf8');
      assert.match(contents, /Public/);
      assert.doesNotMatch(contents, /sentinel/);
    }
    for (const [id, , paged] of cases) {
      const read = await extract('#' + id);
      assert.equal(read.coverage.external_pagination, paged, id);
      assert.equal(read.dataset_complete, !paged, id);
    }
    console.log(JSON.stringify({ passed: true, mode, pagerCases: cases.length, controls: true, staleCheckpoint: true, protectedExport: true }));
  } finally {
    try { await client.closeAsync(6000); } finally { await fixture.close(); }
  }
}
const site = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html));
site.listen(0, '127.0.0.1');
await once(site, 'listening');
try {
  for (const mode of process.platform === 'win32' ? ['off', 'auto'] : ['off']) await exercise(mode, `http://127.0.0.1:${site.address().port}/`);
} finally {
  site.close();
  site.closeAllConnections();
}
