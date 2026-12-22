// Shared with the Node adapters. MV3 loads this file as a classic local script.
{
// Only these four primitive arguments cross the boundary. Never interpolate a
// caller's selector into source code or follow pagination controls here.
function tableDomArgs({ selector, tableIndex = 0, offset = 0, limit = 1000 } = {}) {
  if (!Number.isSafeInteger(tableIndex) || tableIndex < 0 || tableIndex > 1000 ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error('INVALID_ARGUMENTS: Invalid table index, offset or limit.');
  }
  return [typeof selector === 'string' && selector.trim() ? selector.trim() : 'table', tableIndex, offset, limit];
}

function extractTableDom(selector = 'table', tableIndex = 0, offset = 0, limit = 1000) {
  const tables = Array.from(document.querySelectorAll(selector)).filter(node => node.localName === 'table');
  const table = tables[tableIndex];
  const result = {
    selector, table_index: tableIndex, table_count: tables.length, table_found: Boolean(table), source_id: null,
    offset, limit, next_offset: null, total_rows: null, rows: [], row_sources: [], columns: [], spans: [],
    schema_valid: false, cell_alignment_valid: false, virtualized: false, pagination_complete: false,
    truncated: false, dataset_complete: false, warnings: [],
    coverage: { scope: 'dom_table', external_pagination: false, budget_exceeded: false }
  };
  if (!table) {
    result.warnings.push('No matching table was found.');
    return result;
  }

  // Hard scan limits also apply to rows outside this window. Do not advertise
  // a resumable source if its layout or identity could not be established.
  function exhausted(message) {
    result.coverage.budget_exceeded = result.truncated = true;
    result.warnings.push(message);
    return result;
  }
  if (table.rows.length > 50000) return exhausted('Table exceeds the DOM row scan budget.');
  const rowNodes = Array.from(table.rows); // excludes rows inside nested tables
  let headers = table.tHead?.rows.length ?? 0;
  if (!headers && !table.tHead) {
    for (const row of rowNodes) {
      if (row.cells.length > 256) return exhausted('Table exceeds the column scan budget.');
      if (!row.cells.length || !Array.from(row.cells).every(c => c.localName === 'th' && !/^row/.test(c.scope))) break;
      headers++;
    }
  }
  const total = result.total_rows = rowNodes.length - headers;
  const declaredRows = Number(table.getAttribute('aria-rowcount'));
  result.virtualized = declaredRows === -1 || declaredRows > rowNodes.length ||
    Boolean(table.closest('[data-virtualized]:not([data-virtualized="false"]),[data-virtual]:not([data-virtual="false"]),.virtualized,.virtual-scroll,.ReactVirtualized__Table')) ||
    rowNodes.some((row, i) => row.hasAttribute('aria-rowindex') && Number(row.getAttribute('aria-rowindex')) !== i + 1);
  const pager = '[rel~="next"],[rel~="prev"],.pagination,.pager,[data-pagination],[aria-label*="pagination" i],[aria-label*="next page" i],[aria-label*="下一页"]';
  const pagerNearby = [table.nextElementSibling, table.previousElementSibling].some(node => {
    if (!node || node.matches('table') || node.querySelector('table')) return false;
    if (node.matches(pager) || node.querySelector(pager)) return true;
    return node.matches('button,a,[role="button"]') && /^(?:(?:next|previous)(?: page)?|[上下]一?页)$/i.test(node.textContent.trim());
  });
  result.coverage.external_pagination = pagerNearby || Boolean(table.tFoot?.querySelector(pager)) ||
    Number(table.getAttribute('data-total-rows')) > total || Number(table.getAttribute('data-total-pages')) > 1;
  if (result.virtualized) result.warnings.push('Virtualized table. Only rows loaded in the DOM are available.');
  if (result.coverage.external_pagination) result.warnings.push('Pagination detected. Other pages were not read.');
  result.coverage.loading = Boolean(table.closest('[aria-busy="true"]')) || document.readyState === 'loading';
  if (result.coverage.loading) result.warnings.push('Table may still be loading.');
  if (offset > total) result.warnings.push('Offset exceeds the number of loaded rows.');

  // A non-security change detector for joining pages. Include values outside
  // this slice so a same-length update between calls invalidates the cursor.
  let hash = 2166136261, check = 5381;
  function mix(text) {
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      hash = Math.imul(hash ^ code, 16777619);
      check = Math.imul(check, 33) ^ code;
    }
  }
  mix(JSON.stringify([selector, tableIndex, performance.timeOrigin, total, headers, table.id]));
  const encoder = new TextEncoder();
  const bytes = value => encoder.encode(JSON.stringify(value)).length;
  function cellText(cell) {
    // Do not mix a nested table or executable/style content into the outer cell.
    const walker = document.createTreeWalker(cell, 5, node => {
      if (node.nodeType === 3) return 1;
      return ['table', 'script', 'style', 'template'].includes(node.localName) ? 2 : 3;
    });
    let text = '', node;
    while ((node = walker.nextNode())) {
      text += node.data;
      if (text.length > 1024 * 1024) return undefined;
    }
    return text.replace(/\s+/g, ' ').trim() || null;
  }

  const labels = [], pending = [], page = [];
  let width = 0, aligned = true, scanned = 0, slots = 0, groupEnd = 0, pageBytes = 0, headerChars = 0;
  for (let i = 0; i < rowNodes.length; i++) {
    const node = rowNodes[i], r = i - headers;
    if (i === groupEnd) {
      // rowSpan=0 covers only the remaining rows in its own row group.
      groupEnd = i + 1;
      while (groupEnd < rowNodes.length && rowNodes[groupEnd].parentElement === node.parentElement) groupEnd++;
      if (i < headers) groupEnd = Math.min(groupEnd, headers);
    }
    const values = [], spans = [];
    for (let col = 0; col < pending.length; col++) {
      const span = pending[col];
      if (span && span.end > i) values[col] = span.value;
    }
    let col = 0;
    mix('|');
    for (const cell of node.cells) {
      while (Object.hasOwn(values, col)) col++;
      const n = cell.colSpan, height = Math.min(cell.rowSpan || groupEnd - i, groupEnd - i);
      if (col + n > 256) return exhausted('Table exceeds the column scan budget.');
      const value = cellText(cell);
      if (value === undefined || (scanned += value?.length ?? 0) > 8 * 1024 * 1024) return exhausted('Table exceeds the text scan budget.');
      mix(JSON.stringify([col, height, n, value]));
      if (n > 1 || height > 1) spans.push({ row: r, column: col, rowspan: height, colspan: n });
      for (let j = 0; j < n; j++, col++) {
        if (Object.hasOwn(values, col)) aligned = false;
        // Repeat vertically merged values. Horizontally merged body cells
        // occupy one value followed by nulls so subsequent columns stay put.
        values[col] = j && r >= 0 ? null : value;
        if (height > 1) pending[col] = { value: values[col], end: i + height };
        if (r < 0 && value) {
          if ((headerChars += value.length) > 12 * 1024) return exhausted('Table exceeds the header byte budget.');
          (labels[col] ??= []).push(value);
        }
      }
    }
    if ((slots += values.length) > 1000000) return exhausted('Table exceeds the layout scan budget.');
    if (i && values.length !== width) aligned = false;
    width = Math.max(width, values.length);
    if (r >= offset && r - offset < limit && pageBytes < 192 * 1024) {
      const size = bytes(values) + bytes(spans);
      page.push({ values, spans, size });
      pageBytes += size;
    }
  }
  result.source_id = `dom:${(hash >>> 0).toString(16).padStart(8, '0')}${(check >>> 0).toString(16).padStart(8, '0')}`;
  const names = Array.from({ length: width }, (_, i) => labels[i]?.join(' / ') || `column_${i + 1}`);
  if (bytes(names) > 12 * 1024) return exhausted('Table exceeds the header byte budget.');
  result.columns = names;
  if (new Set(names).size !== names.length) result.warnings.push('Duplicate column names were disambiguated by position.');
  if (!width) result.warnings.push('No columns were available.');
  result.schema_valid = width > 0;
  result.cell_alignment_valid = aligned;

  // Reserve room for object keys after normalization, source references and
  // disambiguating suffixes. Return only whole rows. Never yield a stuck cursor.
  const overhead = bytes(names) + width * 10 + 96;
  let remaining = 192 * 1024;
  for (const { values, spans, size } of page) {
    if (size + overhead > remaining) {
      if (!result.rows.length) return exhausted('A single row exceeds the extraction byte budget.');
      break;
    }
    remaining -= size + overhead;
    result.row_sources.push([{ source: `dom:table-${tableIndex}`, row: offset + result.rows.length }]);
    result.rows.push(values);
    result.spans.push(...spans);
  }
  const end = offset + result.rows.length;
  if (end < total) result.next_offset = end;
  result.truncated = end < total;
  result.pagination_complete = offset === 0 && end === total && !result.virtualized && !result.coverage.external_pagination && !result.coverage.loading;
  result.dataset_complete = result.schema_valid && aligned && result.pagination_complete;
  return result;
}
globalThis.wcuTableDom = Object.freeze({ extractTableDom, tableDomArgs });
}
