// The MV3 worker and the two Node browser adapters use the same local source.
import '../extension/table-dom.js';
import { table } from './structured-extraction.mjs';
export const { extractTableDom, tableDomArgs } = globalThis.wcuTableDom;

// Only file exports assemble an oversized row. An extract_table observation
// must remain bounded, and a partial row must never become a checkpoint.
export async function readTableDom(args, evaluate, signal) {
  const params = tableDomArgs(args);
  const initial = await evaluate(params);
  if (!initial || typeof initial !== 'object') throw new Error('BROWSER_DOM_READ_FAILED: The page DOM returned no table data.');
  if (!args.exportRows || !initial.coverage?.oversized_row) return table(initial);

  const pieces = [];
  let page, count;
  do {
    signal?.throwIfAborted();
    const part = await evaluate([...params, pieces.length]);
    const fragment = part?.row_part;
    count ??= fragment?.count;
    if (!initial.source_id || part?.source_id !== initial.source_id || part.offset !== initial.offset ||
        !Number.isInteger(count) || count < 1 || count > 128 || fragment?.count !== count ||
        fragment.index !== pieces.length || typeof fragment.text !== 'string' || !fragment.text.length || fragment.text.length > 64 * 1024 + 1) {
      throw new Error('BROWSER_DOM_READ_FAILED: Table changed or a row part was missing. Read the table again.');
    }
    page ??= part;
    pieces.push(fragment.text);
  } while (pieces.length < count);
  signal?.throwIfAborted();
  let row;
  try { row = JSON.parse(pieces.join('')); } catch { /* Invalid or truncated browser response. */ }
  if (!Array.isArray(row) || row.length !== 2 || !row.every(Array.isArray)) {
    throw new Error('BROWSER_DOM_READ_FAILED: Invalid row parts.');
  }
  const [values, spans] = row;
  return table({ ...page, rows: [values], spans });
}
