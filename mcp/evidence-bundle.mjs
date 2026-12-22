/** Evidence bundle writer for structured extraction results. */
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { table as normalizeTable } from './structured-extraction.mjs';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function sha256(value, encoding = 'utf8') {
  const bytes = Buffer.isBuffer(value) || value instanceof Uint8Array ? value : Buffer.from(String(value), encoding);
  return createHash('sha256').update(bytes).digest('hex');
}

export const hash = sha256;

export async function sha256File(file) {
  return sha256(await readFile(file));
}

function csvCell(value) {
  if (value == null) return '';
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  // Quoting alone does not prevent a spreadsheet from evaluating formulas.
  // Keep typed numbers numeric and preserve all original values in extraction.json.
  if (typeof value === 'string' && /^(?:[\t\r\n]|[\s\p{Cc}\p{Cf}]*[=+\-@＝＋－＠])/u.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** Serialize an extraction's rows to deterministic UTF-8 CSV. */
export function toCsv(extraction) {
  const result = extraction?.columns && extraction?.rows && extraction.rows.every(isObject)
    ? extraction : normalizeTable(extraction ?? {});
  const names = result.columns.map(column => typeof column === 'string' ? column : column.name);
  return [names.map(csvCell).join(','), ...result.rows.map(row => names.map(name => csvCell(row[name])).join(','))].join('\r\n') + '\r\n';
}

export const serializeCsv = toCsv;

function sidecarFor(result, csv, metadata = {}) {
  return {
    ...structuredClone(metadata),
    schema_version: result.schema_version,
    sha256: sha256(csv),
    content_type: 'text/csv; charset=utf-8',
    columns: result.columns,
    row_count: result.rows.length,
    coverage: result.coverage,
    warnings: result.warnings,
    dataset_complete: result.dataset_complete === true,
  };
}

/** Create the CSV payload and sidecar metadata without touching disk. */
export function createEvidenceBundle(input = {}) {
  const extraction = normalizeTable(input.extraction ?? input.table ?? input);
  const csv = toCsv(extraction);
  if (input.csv !== undefined && input.csv !== csv) throw new Error('Evidence CSV does not match extraction');
  const metadata = sidecarFor(extraction, csv, input.metadata ?? input.sidecar ?? {});
  return {
    extraction,
    csv,
    metadata,
    files: {
      'data.csv': csv,
      'data.csv.json': JSON.stringify(metadata, null, 2) + '\n',
      'data.csv.meta.json': JSON.stringify(metadata, null, 2) + '\n',
      'extraction.json': JSON.stringify(extraction, null, 2) + '\n',
    },
  };
}

export const buildEvidenceBundle = createEvidenceBundle;

const payloadNames = ['data.csv', 'data.csv.json', 'data.csv.meta.json', 'extraction.json'];
const invalid = message => new Error(`EVIDENCE_INVALID: ${message}`);
const conflict = () => new Error('EVIDENCE_EXISTS: bundle or chunk already exists. Use a new name or the latest checkpoint.');

async function requireDirectory(directory, create = false) {
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw invalid('Expected a directory, not a link');
}

async function requireAbsent(target) {
  try { await lstat(target); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw conflict();
}

async function publish(destination, bundle, progress, signal) {
  const { files, extraction, metadata } = bundle;
  const manifest = {
    schema_version: extraction.schema_version,
    created_at: new Date().toISOString(),
    files: Object.fromEntries(Object.entries(files).map(([name, contents]) => [name, { bytes: Buffer.byteLength(contents), sha256: sha256(contents) }])),
    dataset_complete: extraction.dataset_complete === true,
    ...progress,
  };
  const staging = await mkdtemp(path.join(path.dirname(destination), '.evidence-'));
  try {
    for (const [name, contents] of Object.entries({ ...files, 'manifest.json': JSON.stringify(manifest, null, 2) + '\n' })) {
      await writeFile(path.join(staging, name), contents, { flag: 'wx', mode: 0o600, signal });
    }
    await requireAbsent(destination);
    signal?.throwIfAborted();
    await rename(staging, destination);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return { path: destination, manifest, metadata, extraction };
}

function validatePage(page) {
  const { offset, total_rows: total, source_id: source, next_offset: next, rows } = page;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(total) || total < 1 ||
      typeof source !== 'string' || !source || !rows.length || offset + rows.length > total ||
      next !== (offset + rows.length < total ? offset + rows.length : null)) {
    throw invalid('Invalid chunk source, offset, total_rows or next_offset');
  }
}

function mergePages(pages) {
  const first = pages[0];
  const valid = pages.every(page => page.table_found && page.schema_valid && page.cell_alignment_valid && !page.coverage.legacy_reader);
  const virtualized = pages.some(page => page.virtualized);
  const external_pagination = pages.some(page => page.coverage.external_pagination);
  const budget_exceeded = pages.some(page => page.coverage.budget_exceeded);
  const loading = pages.some(page => page.coverage.loading);
  const pagination_complete = !virtualized && !external_pagination && !budget_exceeded && !loading;
  return normalizeTable({
    ...first, offset: 0, next_offset: null, limit: first.total_rows,
    rows: pages.flatMap(page => page.rows), row_sources: pages.flatMap(page => page.row_sources),
    spans: [...new Map(pages.flatMap(page => page.spans).map(span => [JSON.stringify(span), span])).values()],
    warnings: pages.flatMap(page => page.warnings),
    schema_valid: pages.every(page => page.schema_valid),
    cell_alignment_valid: pages.every(page => page.cell_alignment_valid),
    coverage: { ...first.coverage, external_pagination, budget_exceeded, loading },
    virtualized, pagination_complete, truncated: budget_exceeded,
    dataset_complete: valid && pagination_complete,
  });
}

// The caller retains a digest of the latest immutable chunk. Each chunk commits
// to its predecessor. Check one link per append and the entire chain on export.
const checkpointFor = manifest => `${manifest.offset}.${sha256(JSON.stringify(manifest))}`;

async function previousPage(partial, token, binding, page) {
  const match = typeof token === 'string' && /^(0|[1-9]\d{0,15})\.[a-f0-9]{64}$/.exec(token);
  if (!match || Number(match[1]) >= page.offset) throw invalid('Invalid checkpoint or offset');
  const previous = await readEvidenceBundle(path.join(partial, match[1]));
  const { extraction, manifest } = previous;
  validatePage(extraction);
  if (checkpointFor(manifest) !== token || manifest.binding !== binding || manifest.offset !== extraction.offset ||
      extraction.next_offset !== page.offset || extraction.source_id !== page.source_id ||
      extraction.total_rows !== page.total_rows || extraction.schema_version !== page.schema_version ||
      !isDeepStrictEqual(extraction.columns, page.columns)) {
    throw invalid('Checkpoint, scope, offset, source or schema mismatch');
  }
  return previous;
}

async function reserve(directory) {
  try { await mkdir(directory, { mode: 0o700 }); } catch (error) {
    if (error.code === 'EEXIST') throw conflict();
    throw error;
  }
}

/**
 * writeEvidenceBundle(destination, { extraction, metadata?, scope?, offset?, checkpoint?, signal? }).
 * Start at offset 0. For a non-null nextOffset, pass the returned checkpoint,
 * same destination/scope and next extraction. Partial paths hold one verified
 * chunk each. Only the final call publishes the combined bundle at destination.
 */
export async function writeEvidenceBundle(destination, input = {}) {
  if (isObject(destination)) {
    input = destination;
    destination = input.outputDir ?? input.directory ?? input.dir;
  }
  if (!destination) throw new TypeError('An evidence bundle destination is required');
  const { signal } = input;
  signal?.throwIfAborted();
  const root = path.resolve(destination);
  const parent = path.dirname(root);
  const partial = path.join(parent, `.${path.basename(root)}.partial`);
  const page = normalizeTable(input.extraction ?? input.table ?? input);
  const offset = page.offset ?? 0;
  const nextOffset = page.next_offset ?? null;
  const checkpoint = input.checkpoint ?? null;
  if ((input.offset !== undefined && input.offset !== offset) || (checkpoint === null) !== (offset === 0)) {
    throw invalid('A continuation requires the matching offset and checkpoint');
  }
  if (offset || nextOffset !== null) validatePage(page);
  if (page.coverage.scope === 'dom_table' && page.row_sources.some((items, i) => items.some(item => item.row !== offset + i))) {
    throw invalid('DOM row source does not match chunk offset');
  }
  const binding = sha256(JSON.stringify([root, input.scope ?? null]));
  let metadata = input.metadata ?? input.sidecar ?? {};
  if (!isObject(metadata)) throw invalid('Expected metadata object');
  await requireDirectory(parent, true);
  await requireAbsent(root);
  const history = [];
  if (checkpoint !== null) {
    await requireDirectory(partial);
    let token = checkpoint;
    let current = page;
    do {
      signal?.throwIfAborted();
      const prior = await previousPage(partial, token, binding, current);
      history.push({ path: prior.path, extraction: prior.extraction, manifest: prior.manifest });
      token = prior.manifest.previous;
      current = prior.extraction;
    } while (nextOffset === null && current.offset > 0);
    const saved = history[0].manifest.metadata;
    if (Object.keys(metadata).length && !isDeepStrictEqual(saved, metadata)) throw invalid('Checkpoint metadata mismatch');
    metadata = saved;
  }
  const complete = nextOffset === null;
  signal?.throwIfAborted();
  const extraction = complete && history.length ? mergePages([...history.reverse().map(item => item.extraction), page]) : page;
  const bundle = createEvidenceBundle({ extraction, metadata, csv: input.csv });
  if (input.files !== undefined && !isDeepStrictEqual(bundle.files, input.files)) throw invalid('Unexpected bundle files');
  // Exclusive claims serialize same-name starts and racing consumers of one token.
  const claim = offset ? path.join(partial, `${offset}.lock`) : partial;
  await reserve(claim);
  let written;
  try {
    await requireAbsent(root);
    const chunk = path.join(partial, String(offset));
    await requireAbsent(chunk);
    written = await publish(complete ? root : chunk, bundle, complete ? {} : {
      offset, binding, previous: checkpoint, metadata, nonce: randomUUID(),
    }, signal);
  } finally {
    if (offset || complete || !written) await rmdir(claim).catch(() => {});
  }
  if (complete && history.length) {
    // Never recursively remove a user-controlled directory or unrelated files.
    for (const prior of history) {
      for (const name of [...payloadNames, 'manifest.json']) await unlink(path.join(prior.path, name)).catch(() => {});
      await rmdir(prior.path).catch(() => {});
    }
    await rmdir(partial).catch(() => {});
  }
  return { ...written, checkpoint: complete ? null : checkpointFor(written.manifest), nextOffset };
}

export const stageEvidenceBundle = writeEvidenceBundle;
export const writeBundle = writeEvidenceBundle;
export const stageBundle = writeEvidenceBundle;

export async function readEvidenceBundle(directory, { verify = true } = {}) {
  const root = path.resolve(directory);
  await requireDirectory(root);
  async function read(name) {
    const file = path.join(root, name);
    if (!(await lstat(file)).isFile()) throw invalid(`Expected regular file: ${name}`);
    return readFile(file);
  }
  const manifest = JSON.parse(await read('manifest.json'));
  if (!isObject(manifest.files) || !isDeepStrictEqual(Object.keys(manifest.files).sort(), payloadNames)) {
    throw invalid('Unexpected manifest files');
  }
  const files = {};
  for (const name of payloadNames) {
    const bytes = await read(name);
    const info = manifest.files[name];
    if (verify && (info?.bytes !== bytes.length || sha256(bytes) !== info.sha256)) throw new Error(`Evidence hash mismatch: ${name}`);
    files[name] = bytes.toString('utf8');
  }
  const extraction = JSON.parse(files['extraction.json']);
  const metadata = JSON.parse(files['data.csv.json']);
  const csv = files['data.csv'];
  if (verify && (manifest.dataset_complete !== extraction.dataset_complete || manifest.schema_version !== extraction.schema_version ||
      csv !== toCsv(extraction) || !isDeepStrictEqual(metadata, sidecarFor(extraction, csv, metadata)) ||
      !isDeepStrictEqual(metadata, JSON.parse(files['data.csv.meta.json'])))) throw invalid('Inconsistent evidence bundle');
  return { path: root, manifest, extraction, metadata, csv };
}

export default { sha256, toCsv, createEvidenceBundle, writeEvidenceBundle, stageEvidenceBundle, readEvidenceBundle };
