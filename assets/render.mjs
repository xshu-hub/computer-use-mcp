// npm run assets:render generates the gallery. npm run check:assets is read-only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';

const root = new URL('../', import.meta.url);
const manifest = new URL('manifest.json', import.meta.url);
const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--check'), 'Usage: node assets/render.mjs [--check]');
const check = args.length === 1;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const read = name => readFileSync(new URL(name, root));
const groups = ['ui', 'browser', 'diagrams', 'market'];
const slides = Array.from({ length: 6 }, (_, i) => 'assets/market/market-' + (i + 1) + '.png');
const sizes = new Map(slides.map(name => [name, [1500, 1000]]));
sizes.set('assets/cover.png', [2000, 667]);
sizes.set('assets/logo.png', [1024, 1024]);
sizes.set('assets/market/icon-180.png', [180, 180]);
for (const size of [16, 32, 48, 128]) sizes.set('extension/icons/icon-' + size + '.png', [size, size]);
for (const lang of ['en', 'zh']) {
  sizes.set('assets/browser/window-' + lang + '.png', [1280, 900]);
  for (const section of ['general', 'tools', 'browser', 'failsafe', 'concurrency', 'overlay']) {
    // Height is adjusted to show the entire form with the installed fonts.
    sizes.set('assets/ui/' + section + '-' + lang + '.png', [2360, null]);
  }
  // The 1600 × 900 dedicated window includes the browser frame.
  for (const page of ['orders', 'form']) sizes.set('assets/browser/' + page + '-' + lang + '.png', [1584, 805]);
  for (const theme of ['dark', 'light']) {
    const suffix = '-' + lang + '-' + theme + '.png';
    sizes.set('assets/diagrams/architecture' + suffix, [1920, 1288]);
    sizes.set('assets/diagrams/how-it-works' + suffix, [1920, 1350]);
    for (const app of ['chrome', 'edge']) sizes.set('assets/diagrams/store-' + app + suffix, [516, 140]);
  }
}

function inspectPng(name, bytes) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', name);
  let data = false;
  let end = false;
  for (let offset = 8; offset < bytes.length;) {
    assert.ok(offset + 12 <= bytes.length && !end, 'Unexpected data in ' + name);
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const crc = offset + 8 + length;
    assert.ok(crc + 4 <= bytes.length, 'Truncated ' + type + ' in ' + name);
    assert.equal(crc32(bytes.subarray(offset + 4, crc)), bytes.readUInt32BE(crc), 'Invalid ' + type + ' in ' + name);
    if (offset === 8) assert.ok(type === 'IHDR' && length === 13, name);
    if (type === 'IDAT' && length) data = true;
    if (type === 'IEND') end = length === 0;
    offset = crc + 4;
  }
  assert.ok(data && end, 'Incomplete PNG ' + name);
  const [width, height] = sizes.get(name);
  assert.equal(bytes.readUInt32BE(16), width, name + ' width');
  const actualHeight = bytes.readUInt32BE(20);
  assert.ok(height === null ? actualHeight >= 1200 : actualHeight === height, name + ' height');
  return { width, height: actualHeight, sha256: digest(bytes) };
}

assert.deepEqual(JSON.parse(read('screenshots.json')), slides, 'Check screenshots.json order');
if (!check) {
  for (const group of groups) {
    const result = spawnSync(process.execPath, ['assets/' + group + '/render.mjs'], {
      cwd: root, stdio: 'inherit', windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Failed to render ' + group);
  }
}
const files = readdirSync(new URL('assets/', root), { recursive: true })
  .map(file => 'assets/' + file.replaceAll('\\', '/')).sort();
const icons = readdirSync(new URL('extension/icons/', root)).map(name => 'extension/icons/' + name);
const pngs = [...files, ...icons].sort().filter(name => /\.png$/i.test(name));
assert.deepEqual(pngs, [...sizes.keys()].sort(), 'Missing or unexpected image');
const sources = [
  ...files.filter(name => /\.(?:svg|css|html|m?js)$/.test(name)),
  'screenshots.json', 'client/strings/en.json', 'client/strings/zh.json',
  'mcp/management-ui.mjs', 'mcp/management-library.mjs', 'mcp/management-controls.mjs', 'mcp/management-theme.mjs',
  'mcp/management-run-center.mjs',
  'mcp/overlay-strings.mjs', 'mcp/settings-schema.mjs', 'mcp/settings.mjs',
].sort();
// The isolated page and management UI must work without external assets.
const mark = read('assets/icon.svg').toString('utf8').match(/<(?:rect|path) [^>]+\/>/g);
assert.ok(mark?.length, 'Missing project mark');
for (const file of ['mcp/management-ui.mjs', 'extension/page-operations.js']) {
  const source = read(file).toString('utf8');
  for (const shape of mark) assert.ok(source.includes(shape), 'Update the inline project mark in ' + file);
}
const inputs = Object.fromEntries(sources.map(name => [name, digest(read(name).toString('utf8').replace(/\r\n/g, '\n'))]));
const outputs = Object.fromEntries(pngs.map(name => [name, inspectPng(name, read(name))]));
assert.equal(new Set(Object.values(outputs).map(image => image.sha256)).size, pngs.length, 'Duplicate gallery images');
const current = { inputs, outputs };
if (check) {
  const recorded = JSON.parse(readFileSync(manifest, 'utf8'));
  const drift = [];
  for (const key of ['inputs', 'outputs']) {
    for (const name of new Set([...Object.keys(recorded[key]), ...Object.keys(current[key])])) {
      if (JSON.stringify(current[key][name]) !== JSON.stringify(recorded[key][name])) drift.push(name);
    }
  }
  if (drift.length) throw new Error('Run npm run assets:render after changes to ' + drift.join(', '));
} else {
  writeFileSync(manifest, JSON.stringify(current, null, 2) + '\n');
}
console.log(JSON.stringify({ checked: true, sources: sources.length, images: pngs.length, regenerated: !check }));
