/**
 * Small, dependency-free contract for tabular extraction results.
 *
 * The module deliberately does not know how a page or desktop application was
 * read. Callers provide rows and source references; this keeps the result
 * useful for both browser and native extraction paths.
 */

export const SCHEMA_VERSION = 1;
export const schema_version = SCHEMA_VERSION;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function columnNames(columns, rows = []) {
  if (Array.isArray(columns)) {
    return columns.map((column, index) => {
      if (typeof column === 'string') return column;
      if (isObject(column) && column.name != null) return String(column.name);
      return `column_${index + 1}`;
    });
  }
  const firstArray = rows.find(row => Array.isArray(row));
  if (firstArray) return firstArray.map((_, index) => `column_${index + 1}`);
  const first = rows.find(row => isObject(row));
  return first ? Object.keys(first) : [];
}

function normalizeColumns(columns, rows) {
  const names = columnNames(columns, rows);
  // Keep original keys like Price_2 available even when Price occurs twice.
  const reserved = new Set(names), used = new Set(), suffix = new Map();
  return names.map((label, index) => {
    const supplied = Array.isArray(columns) && isObject(columns[index]) ? columns[index] : null;
    const base = label.trim() ? label : `column_${index + 1}`;
    let name = base;
    if (used.has(name) || (name !== label && reserved.has(name))) {
      let n = suffix.get(base) ?? 2;
      do { name = `${base}_${n++}`; } while (used.has(name) || reserved.has(name));
      suffix.set(base, n);
    }
    used.add(name);
    return { ...supplied, ...(name !== label ? { label } : {}), name };
  });
}

function normalizeRows(rows, columns) {
  const names = columns.map(column => column.name);
  return (Array.isArray(rows) ? rows : []).map(row => {
    if (Array.isArray(row)) {
      return Object.fromEntries(names.map((name, index) => [name, row[index] ?? null]));
    }
    if (isObject(row)) return Object.fromEntries(names.map(name => [name, Object.hasOwn(row, name) ? row[name] ?? null : null]));
    return Object.fromEntries(names.map(name => [name, name === names[0] ? row : null]));
  });
}

function normalizeRowSources(rowSources, rowCount, source) {
  const values = Array.isArray(rowSources)
    ? rowSources
    : (isObject(rowSources)
      ? Array.from({ length: rowCount }, (_, index) => rowSources[index] ?? rowSources[String(index)])
      : (source != null ? Array.from({ length: rowCount }, () => source) : []));
  return Array.from({ length: rowCount }, (_, index) => {
    const value = values[index];
    if (value == null) return [];
    if (Array.isArray(value)) return value.map(item => structuredClone(item));
    return [structuredClone(value)];
  }).map((items, index) => items.map(item => {
    if (typeof item === 'string') return { source: item, row: index };
    return isObject(item) ? { ...item, row: item.row ?? index } : { source: String(item), row: index };
  }));
}

function hasSource(items) {
  return Array.isArray(items) && items.some(item => typeof item?.source === 'string' && item.source.trim());
}

function verifiedEmpty(input) {
  return input.table_found === true && Boolean(input.source_id) && input.total_rows === 0 && input.offset === 0;
}

function completePage(input, rowCount) {
  return !input.truncated && !input.virtualized && input.next_offset == null && !input.offset &&
    (input.total_rows == null || input.total_rows === rowCount) && input.table_found !== false &&
    input.pagination_complete !== false && !input.coverage?.external_pagination && !input.coverage?.budget_exceeded && !input.coverage?.loading;
}

/** Build a normalized extraction result from rows and source evidence. */
export function table(input = {}, options = {}) {
  // Accept table(rows, options) as a convenience in addition to table({...}).
  if (Array.isArray(input)) input = { rows: input, ...options };
  const rowsInput = Array.isArray(input.rows) ? input.rows : [];
  const columns = normalizeColumns(input.columns, rowsInput);
  const rows = normalizeRows(rowsInput, columns);
  const row_sources = normalizeRowSources(input.row_sources ?? input.rowSources, rows.length, input.source);
  const spans = Array.isArray(input.spans) ? input.spans.map(span => structuredClone(span)) : [];
  const warnings = [...new Set([
    ...(Array.isArray(input.warnings) ? input.warnings.map(String) : []),
    ...(columns.length === 0 && rows.length > 0 ? ['No columns were supplied or inferred.'] : []),
  ])];
  const coveredRows = row_sources.filter(hasSource).length;
  const evidence = rows.length ? coveredRows === rows.length : verifiedEmpty(input);
  const schema_valid = input.schema_valid !== false && columns.length > 0;
  const cell_alignment_valid = input.cell_alignment_valid !== false && rowsInput.every(row => {
    if (Array.isArray(row)) return row.length === columns.length;
    if (!isObject(row)) return columns.length === 1;
    return columns.every(({ name }) => Object.hasOwn(row, name)) && Object.keys(row).length === columns.length;
  });
  const coverage = {
    ...(isObject(input.coverage) ? structuredClone(input.coverage) : {}),
    rows_total: rows.length,
    rows_covered: coveredRows,
    columns_total: columns.length,
    spans: spans.length,
    ratio: rows.length ? coveredRows / rows.length : Number(evidence),
  };
  if (coverage.scope === 'dom_table') {
    coverage.source_coverage = coverage.ratio;
    coverage.row_coverage = input.total_rows > 0 ? rows.length / input.total_rows : Number(verifiedEmpty(input));
  }
  // A caller cannot make a result complete merely by setting a flag. Every row
  // needs source evidence (or an explicitly supplied empty-dataset assertion).
  const requestedComplete = input.dataset_complete === true || input.datasetComplete === true;
  const dataset_complete = requestedComplete && evidence && schema_valid && cell_alignment_valid && completePage(input, rows.length);
  if (requestedComplete && !evidence) warnings.push('dataset_complete requires source evidence for every row.');
  if (rows.length && !cell_alignment_valid) warnings.push('Some cells could not be aligned to the column schema.');
  const page = {};
  for (const key of ['selector', 'table_index', 'table_count', 'table_found', 'source_id', 'offset', 'limit',
    'next_offset', 'total_rows', 'pagination_complete', 'truncated', 'virtualized']) {
    if (Object.hasOwn(input, key)) page[key] = input[key];
  }
  return {
    schema_version: input.schema_version ?? SCHEMA_VERSION,
    ...page,
    schema_valid,
    cell_alignment_valid,
    columns,
    rows,
    row_sources,
    spans,
    coverage,
    warnings: [...new Set(warnings)],
    dataset_complete,
  };
}

export const extractTable = table;
export const makeTable = table;
export const normalizeExtraction = table;

/** Discover table-shaped data without scraping or mutating the input. */
export function discover(input, options = {}) {
  if (typeof input === 'string') {
    const lines = input.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.length > 0);
    const headers = lines.length ? parseCsvLine(lines[0]) : [];
    return { tables: headers.length ? [{ name: options.name ?? 'table', columns: headers, rows: lines.slice(1).map(parseCsvLine) }] : [] };
  }
  if (Array.isArray(input)) return { tables: [{ name: options.name ?? 'table', columns: columnNames(null, input), rows: input }] };
  if (!isObject(input)) return { tables: [] };
  if (Array.isArray(input.tables)) {
    return { tables: input.tables.map((item, index) => ({ name: item.name ?? `table_${index + 1}`, ...item })) };
  }
  if (isObject(input.tables)) {
    return { tables: Object.entries(input.tables).map(([name, value]) => ({ name, ...(isObject(value) ? value : { rows: value }) })) };
  }
  if (Array.isArray(input.rows) || Array.isArray(input.columns)) return { tables: [{ name: input.name ?? options.name ?? 'table', ...input }] };
  return { tables: Object.entries(input).filter(([, value]) => Array.isArray(value)).map(([name, rows]) => ({ name, rows, columns: columnNames(null, rows) })) };
}

/** Return discovered table names/definitions, or normalized results if asked. */
export function list(input, options = {}) {
  const tables = discover(input, options).tables;
  if (options.normalize || options.normalized) return tables.map(item => table(item, options));
  return tables;
}

export const discoverTables = discover;
export const listTables = list;

function parseCsvLine(line) {
  const output = [];
  let value = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '"' && quoted && line[i + 1] === '"') { value += '"'; i++; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (char === ',' && !quoted) { output.push(value); value = ''; continue; }
    value += char;
  }
  output.push(value);
  return output;
}

export function validateExtraction(value) {
  const errors = [];
  if (!isObject(value)) errors.push('result must be an object');
  else {
    for (const field of ['schema_version', 'columns', 'rows', 'row_sources', 'spans', 'coverage', 'warnings', 'dataset_complete']) {
      if (!(field in value)) errors.push(`missing ${field}`);
    }
    if (Array.isArray(value.rows) && Array.isArray(value.row_sources) && value.rows.length !== value.row_sources.length) errors.push('rows and row_sources must have equal length');
    if (value.dataset_complete === true) {
      if (!Array.isArray(value.row_sources) || value.row_sources.some(item => !hasSource(item)) || (!value.row_sources.length && !verifiedEmpty(value))) errors.push('complete datasets require row source evidence');
      if (!completePage(value, value.rows?.length)) errors.push('complete datasets cannot be partial pages');
      if (value.schema_valid === false || value.cell_alignment_valid === false) errors.push('complete datasets require a valid schema and aligned cells');
    }
  }
  return { valid: errors.length === 0, errors };
}

export default { SCHEMA_VERSION, table, discover, list, validateExtraction };
