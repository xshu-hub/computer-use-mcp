// Supplement to M3-LIVE-NATIVE. Exercises installed Windows recognizers on
// rendered text. There is no desktop capture, input or language installation.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { packageRoot } from '../m4/tools-client.mjs';

assert.equal(process.platform, 'win32');
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu OCR probe '));
const source = path.join(packageRoot, 'scripts');
const script = path.join(root, 'OCR backend.ps1');
const ps = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File'];
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU_|DSH_)/i.test(key))),
  TEMP: root, TMP: root, LOCALAPPDATA: root, WCU_DATA_DIR: root, WCU_RUN_LIVE_DESKTOP: '0', WCU_BACKEND_TRACE: '1',
};
const options = { cwd: root, windowsHide: true, env };
const prepare = (...args) => promisify(execFile)('powershell.exe', [...ps, ...args], { ...options, timeout: 30000 });

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { if (err.code === 'ESRCH') return false; throw err; }
}

async function check(shell) {
  const child = spawn(shell, [...ps, script, '-Persistent'], options);
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill(), 45000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '', id = 0, reader;
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-6000); });
  child.stdin.on('error', () => {});
  const receive = async () => {
    const { done, value } = await lines.next();
    assert.ok(!done, stderr);
    return JSON.parse(value);
  };
  const request = async args => {
    child.stdin.write(JSON.stringify({ id: ++id, action: 'ocr', args }) + '\n');
    const reply = await receive();
    assert.equal(reply.id, id);
    return reply;
  };
  const results = [];
  try {
    assert.equal((await receive()).type, 'ready');
    const pngPath = path.join(root, 'cjk sample.png');
    const missing = await request({ pngPath, language: 'zz-test-unavailable' });
    assert.equal(missing.ok, false);
    assert.match(missing.error, /not installed.*Installed OCR languages/);
    // Keep the misses too. A successful transport does not establish accuracy.
    for (const [name, expected] of [['small', 'System Settings'], ['cjk', '安装选项'], ['single', 'Settings'], ['small-cjk', '安装选项']]) {
      const bytes = await readFile(path.join(root, name + ' sample.png'));
      const args = name === 'cjk' ? { pngPath } : { png: bytes.toString('base64') };
      const reply = await request({ ...args, language: 'zh-Hans' });
      assert.equal(reply.ok, true, reply.error);
      assert.equal(reply.edition, shell === 'pwsh.exe' ? 'Core' : 'Desktop');
      if (reply.edition === 'Core') {
        assert.ok(Number.isSafeInteger(reply.readerPid) && reply.readerPid > 0);
        reader ??= reply.readerPid;
        assert.equal(reader, reply.readerPid, 'one persistent PS5 reader per PS7 backend');
      } else assert.ok(!reply.readerPid);
      const { text, lines: rows, language, readScale } = reply.ocr;
      assert.match(language, /^zh-Hans/i);
      const matched = text.trim() === expected;
      if (name === 'small') assert.ok(readScale > 1.2 && readScale <= 3);
      const words = rows.flatMap(line => line.words);
      if (matched) {
        assert.ok(words.length);
        // The glyphs were drawn at (24, 18), in the left half of the PNG.
        assert.ok(words[0].x >= 20 && words[0].x <= 38);
        assert.ok(words.every(w => w.x + w.width < 180 && w.y >= 14 && w.y < 44));
      }
      for (const { x, y, width, height } of words) {
        assert.ok(x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 360 && y + height <= 88);
      }
      results.push({ name, language, expected, text, matched, readScale, boxes: words.map(({ x, y, width, height }) => [x, y, width, height]) });
    }
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
    assert.match(stderr, /precompiled=native/);
    assert.match(stderr, /precompiled=ocr/);
    if (reader) {
      for (let i = 0; i < 50 && alive(reader); i++) await delay(100);
      assert.ok(!alive(reader), 'reader still active after EOF');
    }
    return { shell, results, missingLanguageRejected: true, reader: reader ? 'reused-exited' : 'in-process' };
  } finally {
    clearTimeout(timeout);
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await closed;
  }
}

try {
  await mkdir(path.join(root, 'native'));
  for (const file of ['native-loader.ps1', 'wcu-data-paths.ps1', 'native/manifest.json',
    'native/wcu-native-netfx.dll', 'native/wcu-ocr-netfx.dll']) {
    await copyFile(path.join(source, file), path.join(root, file));
  }
  await prepare(path.join(import.meta.dirname, '../m3/native/prepare-ocr.ps1'), '-Source',
    path.join(source, 'windows-uia.ps1'), '-Destination', script, '-UseInstalledEngine');
  await prepare(path.join(import.meta.dirname, 'render-ocr.ps1'), '-Root', root);
  if (process.argv.includes('--corpus')) {
    // This optional characterization deliberately keeps every miss.
    const { stdout } = await promisify(execFile)('powershell.exe', [...ps,
      path.join(import.meta.dirname, 'ocr-labels.ps1'), '-Source', path.join(source, 'windows-uia.ps1'), '-Root', root],
    { ...options, timeout: 180000, maxBuffer: 2 ** 20 });
    const samples = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(samples.length, 96 * 2 * 5);
    assert.equal(new Set(samples.map(r => [r.index, r.hint, r.size].join('/'))).size, samples.length);
    assert.ok(samples.every(r => r.language.startsWith('zh-Hans') && r.scale > 0 && r.scale <= 3));
    const exact = samples.filter(r => r.actual === r.expected).length;
    console.log(JSON.stringify({ samples, exact, blank: samples.filter(r => !r.actual).length }));
  }
  const reports = [];
  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    const report = await check(shell);
    reports.push(report);
    console.log(JSON.stringify(report));
  }
  assert.deepEqual(reports[0].results, reports[1].results, 'both backends must return identical text and coordinates');
  const misses = reports[0].results.filter(result => !result.matched);
  console.log(JSON.stringify({ recognitionPassed: misses.length === 0, misses: misses.map(r => r.name) }));
  if (misses.length) process.exitCode = 1;
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
