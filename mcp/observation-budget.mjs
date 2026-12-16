// Cheaper observations, all opt-in. A UI Automation tree can come back
// as a summary (ids, types, names and states only), within a byte budget, or
// as the change since an earlier read of the same window; an OCR result can be
// held to a byte budget. What a budget leaves out is saved to a file whose path
// the result gives. Byte counts are of the UTF-8 JSON the agent receives.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const bytesOf = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

export function defaultObservationBudget(toolMode) {
  return toolMode === 'lazy' ? 64 * 1024 : undefined;
}

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_PNG_BYTES = 24 * 1024 * 1024;

export function validateDomainToolResult(result) {
  if (!result || !Array.isArray(result.content)) throw new Error('WCU_INVALID_TOOL_RESULT: expected MCP content.');
  for (const part of result.content) {
    if (part?.type !== 'image') continue;
    if (part.mimeType !== 'image/png' || typeof part.data !== 'string' ||
        part.data.length > Math.ceil(MAX_PNG_BYTES / 3) * 4) {
      throw new Error('WCU_INVALID_TOOL_RESULT: invalid PNG image.');
    }
    const bytes = Buffer.from(part.data, 'base64');
    if (bytes.length > MAX_PNG_BYTES || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
        bytes.toString('base64') !== part.data) throw new Error('WCU_INVALID_TOOL_RESULT: invalid PNG image.');
  }
  return result;
}

const CONTROL_STATES = ['checked', 'toggleState', 'selected', 'expanded', 'expandCollapseState',
  'readOnly', 'rangeValue', 'rangeMinimum', 'rangeMaximum'];

// A summary node: what identifies it and its state, no box or class.
export function summarizeTree(node, root = true) {
  if (!node || typeof node !== 'object') return node;
  const out = { id: node.id, controlType: node.controlType };
  if (node.source === 'vision' || node.source === 'ocr') out.source = node.source;
  if (node.name) out.name = node.name;
  if (node.isEnabled === false) out.disabled = true;
  if (node.hasKeyboardFocus === true) out.focused = true;
  if (node.isOffscreen === true) out.offscreen = true;
  for (const key of CONTROL_STATES) if (Object.hasOwn(node, key)) out[key] = node[key];
  if (root && node.nativeWindowHandle) out.nativeWindowHandle = node.nativeWindowHandle;
  if (Array.isArray(node.children) && node.children.length) out.children = node.children.map(child => summarizeTree(child, false));
  return out;
}

// Interactive controls can sit many levels below the root.
// Keep these nodes and their ancestors together when applying
// a depth or size budget.
export const ACTIONABLE = new Set(['Button', 'SplitButton', 'MenuItem', 'MenuBar', 'Menu', 'Hyperlink', 'Edit', 'Document', 'CheckBox', 'RadioButton',
  'ComboBox', 'List', 'ListItem', 'Tab', 'TabItem', 'Tree', 'TreeItem', 'DataItem', 'Slider', 'Spinner', 'ScrollBar', 'Table', 'DataGrid', 'Window']);
export function keepActionable(node) {
  let omitted = 0;
  const walk = (current, root) => {
    const children = [];
    for (const child of current.children ?? []) {
      const kept = walk(child, false);
      if (kept) children.push(kept);
    }
    if (!root && !children.length && !ACTIONABLE.has(current.controlType) && !current.focused && !current.hasKeyboardFocus) { omitted++; return null; }
    const copy = { ...current };
    if (children.length) copy.children = children; else delete copy.children;
    return copy;
  };
  return { tree: walk(node, true), omitted };
}

// The first `count` nodes in breadth-first order. Every parent comes before
// its children, so the cut keeps whole paths from the root.
function firstNodes(root, count) {
  const copies = new Map(), order = [root];
  for (let i = 0; i < order.length; i++) for (const child of order[i].children ?? []) order.push(child);
  const parents = new Map();
  for (const node of order) for (const child of node.children ?? []) parents.set(child, node);
  for (const node of order.slice(0, count)) {
    const copy = { ...node }; delete copy.children;
    copies.set(node, copy);
    const parent = parents.get(node);
    if (parent) (copies.get(parent).children ??= []).push(copy);
  }
  return { tree: copies.get(root), total: order.length };
}
export function cutTree(result, maxBytes) {
  const full = result.tree, { total } = firstNodes(full, 0);
  let low = 1, high = total, best = 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (bytesOf({ ...result, tree: firstNodes(full, mid).tree }) <= maxBytes) { best = mid; low = mid + 1; } else high = mid - 1;
  }
  return { tree: firstNodes(full, best).tree, kept: best, total };
}

const SPILL_DIR = path.join(os.tmpdir(), 'wcu-observations');
// One sweep per output directory and format per minute, including bursts
// of concurrent screenshots. Only remove our UUID files older than 30 min.
export function createObservationWriter(extension, now = Date.now) {
  if (extension !== 'json' && extension !== 'png') throw new TypeError('Unsupported observation format');
  const owned = new RegExp('^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}[.]' + extension + '$');
  const sweeps = new Map();
  async function sweep(dir, cutoff) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (let i = 0; i < entries.length; i += 16) {
      await Promise.all(entries.slice(i, i + 16).map(async entry => {
        if (!entry.isFile() || !owned.test(entry.name)) return;
        const file = path.join(dir, entry.name);
        try {
          const info = await lstat(file);
          if (info.isFile() && info.mtimeMs < cutoff) await unlink(file);
        } catch { /* Another process may already have removed it. */ }
      }));
    }
  }
  return async (dir, data) => {
    const ensureDir = () => mkdir(dir, { recursive: true, mode: 0o700 });
    await ensureDir();
    const time = now();
    // Broker and direct sessions can alternate directories in the same process.
    let last = sweeps.get(dir);
    if (!last || time < last.started || time - last.started >= 60000) {
      last = { started: time, pending: sweep(dir, time - 30 * 60 * 1000) };
      sweeps.delete(dir);
      if (sweeps.size >= 16) sweeps.delete(sweeps.keys().next().value);
      sweeps.set(dir, last);
    }
    await last.pending;
    const file = path.join(dir, randomUUID() + '.' + extension);
    const write = () => writeFile(file, data, { flag: 'wx', mode: 0o600 });
    try { await write(); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // A system temp cleanup can race the write even after mkdir.
      await ensureDir();
      await write();
    }
    return file;
  };
}

const writeScreenshot = createObservationWriter('png');
export async function screenshotFileMetadata(metadata, base64, dir) {
  if (!metadata.path && base64) {
    const bytes = Buffer.from(base64, 'base64');
    const file = await writeScreenshot(dir, bytes);
    metadata = { ...metadata, path: file, bytes: bytes.length };
  }
  return { ...metadata, delivery: 'file', readHint: 'Open the PNG at path with an image-viewing tool.' };
}

const writeObservation = createObservationWriter('json');
export async function spill(result, dir = SPILL_DIR) {
  return writeObservation(dir, JSON.stringify(result));
}

// Even a single root name or auxiliary metadata can exceed the whole budget.
// In that case the file is the only complete result that fits the contract.
export function observationFileResult(result, maxBytes, fullResultPath) {
  const { ok, action, scope, treeId, delta, countedDepth, structuralDepth } = result;
  return { ok, action, scope, treeId, countedDepth, structuralDepth, ...(delta?.fallback ? { delta:{ base:delta.base, fallback:delta.fallback } } : {}),
    truncated:true, truncationReason:'maxBytes', budget:{ maxBytes, steps:[...(result.budget?.steps??[]),'fileOnly'], fullResultPath,
      hint:'Read fullResultPath for the result.' } };
}

// Over maxBytes a tree becomes a summary, then keeps only actionable controls
// and their ancestors, and only then is cut, with the whole result in a file.
export async function budgetTree(result, maxBytes, { save = spill } = {}) {
  if (!result?.tree || !maxBytes || bytesOf(result) <= maxBytes) return result;
  const steps = [], original = result;
  let shaped = result;
  if (result.detailLevel !== 'summary') { shaped = { ...shaped, tree: summarizeTree(shaped.tree), detailLevel: 'summary' }; steps.push('summary'); }
  const response = () => ({ ...shaped, budget: { maxBytes, steps, ...(shaped.budget?.omittedNodes ? { omittedNodes: shaped.budget.omittedNodes } : {}) } });
  if (bytesOf(response()) > maxBytes) {
    const { tree, omitted } = keepActionable(shaped.tree);
    shaped = { ...shaped, tree }; steps.push('actionable');
    shaped.budget = { maxBytes, steps, omittedNodes: omitted };
  }
  if (bytesOf(response()) > maxBytes) {
    const fullResultPath = await save(original);
    const { tree, kept, total } = cutTree({ ...shaped, budget: { maxBytes, steps: [...steps, 'cut'], fullResultPath } }, maxBytes - 400);
    steps.push('cut');
    const cut = { ...shaped, tree, budget: { maxBytes, steps, omittedNodes: (shaped.budget?.omittedNodes ?? 0) + total - kept, fullResultPath,
      hint: 'The tree was cut to fit maxBytes. Read fullResultPath for the whole result, or use find for a specific control.' } };
    return bytesOf(cut) <= maxBytes ? cut : observationFileResult(cut, maxBytes, fullResultPath);
  }
  return response();
}

// Over maxBytes an OCR result drops its word boxes, then its joined text (the
// lines carry it), then lines from the end, with the whole result in a file.
export async function budgetOcr(result, maxBytes, { save = spill } = {}) {
  if (!result || !maxBytes || bytesOf(result) <= maxBytes) return result;
  if (!Array.isArray(result.lines)) return observationFileResult(result, maxBytes, await save(result));
  const steps = [];
  let shaped = { ...result, lines: result.lines.map(({ words, ...line }) => line) }; steps.push('noWordBoxes');
  if (bytesOf(shaped) > maxBytes && typeof shaped.text === 'string') { const { text, ...rest } = shaped; shaped = rest; steps.push('noJoinedText'); }
  if (bytesOf({ ...shaped, budget: { maxBytes, steps } }) <= maxBytes) return { ...shaped, budget: { maxBytes, steps } };
  const fullResultPath = await save(result);
  steps.push('cutLines');
  const lineCount = result.lines.length;
  const fit = count => ({ ...shaped, lines: shaped.lines.slice(0, count), lineCount: result.lineCount ?? lineCount,
    budget: { maxBytes, steps, linesShown: count, fullResultPath, hint: 'Lines were cut to fit maxBytes. Read fullResultPath for every line and word box, or call ocr with a query.' } });
  let low = 0, high = lineCount, best = 0;
  while (low <= high) { const mid = (low + high) >> 1; if (bytesOf(fit(mid)) <= maxBytes) { best = mid; low = mid + 1; } else high = mid - 1; }
  const cut = fit(best);
  return bytesOf(cut) <= maxBytes ? cut : observationFileResult(cut, maxBytes, fullResultPath);
}

// Tree deltas. A read with treeDeltaBase 'start' returns the tree and a treeId;
// a later read of the same window with treeDeltaBase set to that id returns the
// controls added, removed and changed since it. A missing base, another window,
// another view, a truncated tree, or a change to more than 40 % of the controls
// returns the whole tree, saying why.
const DELTA_FIELDS = ['name', 'controlType', 'value', 'isEnabled', 'isOffscreen', 'hasKeyboardFocus', 'disabled', 'focused', 'offscreen', ...CONTROL_STATES];
function flatten(tree) {
  const nodes = new Map();
  const walk = (node, parentId) => {
    const { children, ...fields } = node;
    nodes.set(node.id, { ...fields, parentId });
    for (const child of children ?? []) walk(child, node.id);
  };
  if (tree) walk(tree, null);
  return nodes;
}
export class TreeDeltas {
  constructor(limit = 6) { this.limit = limit; this.entries = new Map(); }
  remember(key, result) {
    const id = 't' + randomUUID().replaceAll('-', '').slice(0, 12);
    this.entries.set(id, { key, nodes: flatten(result.tree), truncated: result.truncated === true });
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
    return id;
  }
  markTruncated(id) {
    const entry = this.entries.get(id);
    if (entry) entry.truncated = true;
  }
  apply(base, key, result) {
    if (!result?.tree) return result;
    const previous = base === 'start' ? null : this.entries.get(base);
    const treeId = this.remember(key, result);
    if (base === 'start') return { ...result, treeId };
    const fallback = reason => ({ ...result, treeId, delta: { base, fallback: reason } });
    if (!previous) return fallback('baseUnknown');
    if (previous.key !== key) return fallback('targetChanged');
    if (previous.truncated || result.truncated === true) return fallback('truncated');
    const now = flatten(result.tree), added = [], changed = [], removed = [];
    for (const [id, node] of now) {
      const before = previous.nodes.get(id);
      if (!before) { added.push(node); continue; }
      const diff = {};
      for (const field of DELTA_FIELDS) if (before[field] !== node[field]) diff[field] = node[field] ?? null;
      if (before.parentId !== node.parentId) diff.parentId = node.parentId;
      if (Object.keys(diff).length) changed.push({ id, ...diff });
    }
    for (const id of previous.nodes.keys()) if (!now.has(id)) removed.push(id);
    const touched = added.length + changed.length + removed.length;
    if (touched > 0.4 * Math.max(now.size, previous.nodes.size)) return fallback('mostlyChanged');
    const { tree, ...rest } = result;
    return { ...rest, treeId, delta: { base, added, removed, changed, unchanged: now.size - added.length - changed.length } };
  }
}

export class ScopedTreeDeltas {
  constructor({ limitPerScope = 6, maxDefaultScopes = 16, maxNamedScopes = 64 } = {}) {
    this.limitPerScope = limitPerScope;
    this.maxDefaultScopes = maxDefaultScopes;
    this.maxNamedScopes = maxNamedScopes;
    this.defaultScopes = new Map();
    this.namedScopes = new Map();
  }
  _pool(named) {
    return named ? this.namedScopes : this.defaultScopes;
  }
  _cap(named) {
    return named ? this.maxNamedScopes : this.maxDefaultScopes;
  }
  forScope(scopeKey, { named = false } = {}) {
    const key = String(scopeKey || 'default');
    const pool = this._pool(named);
    let deltas = pool.get(key);
    if (deltas) {
      pool.delete(key);
      pool.set(key, deltas);
      return deltas;
    }
    const cap = this._cap(named);
    while (pool.size >= cap) pool.delete(pool.keys().next().value);
    deltas = new TreeDeltas(this.limitPerScope);
    pool.set(key, deltas);
    return deltas;
  }
  apply(scopeKey, base, key, result, { named = false } = {}) {
    return this.forScope(scopeKey, { named }).apply(base, key, result);
  }
  markTruncated(scopeKey, id, { named = false } = {}) {
    const pool = this._pool(named);
    pool.get(String(scopeKey || 'default'))?.markTruncated(id);
  }
  deleteScope(scopeKey) {
    const key = String(scopeKey || 'default');
    this.defaultScopes.delete(key);
    this.namedScopes.delete(key);
  }
  clear() {
    this.defaultScopes.clear();
    this.namedScopes.clear();
  }
}
