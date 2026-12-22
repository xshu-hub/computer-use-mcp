// Offline checks for the Markdown conventions used by this project.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { browserReport } from './browser-report.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = name => readFileSync(path.resolve(root, name), 'utf8').replaceAll('\r\n', '\n');
const pkg = JSON.parse(read('package.json'));
// npm and GitHub render the same READMEs. Check links to this repository
// against the working tree, including images and anchors, without a network.
const repo = new URL(pkg.repository.url.replace(/^git\+/, '')).pathname.replace(/\.git$/, '');
const repoPrefixes = [`https://github.com${repo}/blob/master/`, `https://raw.githubusercontent.com${repo}/master/`];
const packaged = new Set(pkg.files.map(file => path.normalize(file)));
const files = [
  ...readdirSync(root),
  ...['assets', 'docs'].flatMap(dir => readdirSync(path.join(root, dir), { recursive: true }).map(f => path.join(dir, f))),
].filter(name => name.endsWith('.md')).sort();
const docs = new Map(files.map(name => [name, read(name)]));
const errors = [];
const counts = { documents: files.length, links: 0, repositoryLinks: 0, anchors: 0, json: 0, scripts: 0 };
const headings = new Map();
const fence = /^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;

for (const [name, text] of docs) {
  const body = text.replace(fence, '');
  const ids = new Set(Array.from(body.matchAll(/\b(?:id|name)=["']([^"']+)["']/g), m => m[1]));
  for (const [, title] of body.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const base = title.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replaceAll(' ', '-');
    let id = base;
    for (let n = 1; ids.has(id); n++) id = base + '-' + n;
    ids.add(id);
  }
  headings.set(name, ids);
}

for (const [name, text] of docs) {
  const error = message => errors.push(name + ' — ' + message);
  for (const [, type, block] of text.matchAll(fence)) {
    if (type.trim() !== 'json') continue;
    // Some examples show several separate tool calls, one JSON object per line.
    const lines = block.trim().split('\n').filter(line => line.trim());
    const objects = lines.length > 1 && lines.every(line => /^\{.*\}$/.test(line)) ? lines : [block];
    for (const object of objects) {
      try { JSON.parse(object); counts.json++; }
      catch (err) { error('Invalid JSON example (' + err.message + ')'); }
    }
  }
  for (const [, command] of text.matchAll(/\bnpm run (?:--silent )?([\w:-]+)/g)) {
    if (!Object.hasOwn(pkg.scripts, command)) error('Unknown npm script ' + command);
    counts.scripts++;
  }
  const body = text.replace(fence, '').replace(/`[^`\n]*`/g, '');
  for (const [, url] of body.matchAll(/(?:\]\(\s*|<(?:img|a|source)\s[^>]*?\b(?:href|src|srcset)=["'])([^)"'\s]+)/gi)) {
    const prefix = repoPrefixes.find(value => url.startsWith(value));
    if (!prefix && /^(?:[a-z][\w+.-]*:|\/\/)/i.test(url)) continue;
    const [link, fragment] = (prefix ? url.slice(prefix.length) : url).split('#');
    const dest = link ? path.join(prefix ? '.' : path.dirname(name), decodeURIComponent(link.split('?')[0])) : name;
    if (prefix) counts.repositoryLinks++;
    else if (packaged.has(name) && !packaged.has(dest)) error('Link target missing from npm package ' + url);
    const file = path.resolve(root, dest);
    counts.links++;
    if (path.isAbsolute(dest) || !file.startsWith(root + path.sep) || !existsSync(file)) {
      error('Invalid local link ' + url);
      continue;
    }
    if (path.relative(realpathSync.native(root), realpathSync.native(file)) !== path.relative(root, file)) {
      error('Check filename case or symlink ' + url);
    }
    if (fragment && dest.endsWith('.md')) {
      if (!headings.get(dest)?.has(decodeURIComponent(fragment))) error('Missing heading ' + url);
      counts.anchors++;
    }
  }
}

const tierGuide = docs.get(path.join('docs', 'impl', 'verification-m2m3.md'));
const { tiers } = JSON.parse(execFileSync(process.execPath, ['test/run-tests.mjs', '--list-tiers'], {
  cwd: root, windowsHide: true, encoding: 'utf8',
}));
for (const [tier, suites] of Object.entries(tiers)) {
  if (!tierGuide.includes('| `' + tier + '` | ' + suites.length + ' |')) {
    errors.push('Update verification-m2m3.md for ' + tier + ' (' + suites.length + ')');
  }
}

const guide = docs.get(path.join('docs', 'tool-context.md'));
const sizes = JSON.parse(read('docs/tool-context-sizes.json'));
if (sizes.version !== pkg.version) errors.push('Update tool measurement version for ' + pkg.version);
for (const mode of [...sizes.modes, ...sizes.componentModes]) {
  const row = [mode.tools, mode.utf8Bytes, mode.utf16CodeUnits, mode.instructionsUtf16CodeUnits];
  if (!guide.replaceAll(',', '').includes('| `' + mode.mode + '` | ' + row.join(' | ') + ' |')) {
    errors.push('Update docs/tool-context.md for ' + mode.mode);
  }
}
const performanceGuide = docs.get(path.join('docs', 'impl', 'browser-performance.md'));
const samples = JSON.parse(read('docs/impl/browser-performance-samples.json'));
if (browserReport(performanceGuide, samples) !== performanceGuide) {
  errors.push('Update performance tables with node scripts/browser-report.mjs --write');
}
if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify({ ...counts, toolModes: sizes.modes.length + sizes.componentModes.length, checked: true }));
}
