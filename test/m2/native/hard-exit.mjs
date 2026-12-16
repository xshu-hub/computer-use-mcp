import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

assert.equal(process.platform, 'win32');
const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-hard-exit-'));
const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const env = { ...process.env, NODE_ENV: 'test', WCU_RUN_LIVE_DESKTOP: '0', WCU_TEST_STOP_GROUP: randomUUID(),
  LOCALAPPDATA: root, TEMP: root, TMP: root };
const argumentsFor = (mode, directory, ...args) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', path.join(import.meta.dirname, 'clipboard-fixture.ps1'), '-Mode', mode, '-Root', directory, ...args];
const run = (mode, directory, ...args) => promisify(execFile)(shell, argumentsFor(mode, directory, ...args),
  { env, timeout: 15000, windowsHide: true });

async function hardKill(directory) {
  await mkdir(directory);
  const child = spawn(shell, argumentsFor('Write', directory), { env, windowsHide: true });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const deadline = AbortSignal.timeout(10000);
  try {
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const line = await Promise.race([once(lines, 'line', { signal: deadline }),
      closed.then(() => { throw Error('Clipboard fixture exited early: ' + stderr); })]);
    const record = JSON.parse(line[0]);
    assert.equal(record.pid, child.pid);
    const bytes = await readFile(record.journal + '.clipboard');
    assert.equal(bytes.subarray(0, 16).toString('base64'), record.marker);
    for (const text of ['original clipboard fixture', 'fake payload to paste', 'UnapprovedCustomFormat']) {
      assert.ok(!bytes.includes(Buffer.from(text)) && !bytes.includes(Buffer.from(text, 'utf16le')));
    }
    assert.ok(child.kill('SIGKILL'));
    assert.equal((await closed)[1], 'SIGKILL');
    await assert.rejects(readFile(path.join(directory, 'finally.txt')), { code: 'ENOENT' });
    return record;
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

try {
  const builder = path.resolve(import.meta.dirname, '../../../scripts/build-native.ps1');
  const integrity = await promisify(execFile)(shell, ['-NoProfile', '-File', builder, '-Check'], { env, windowsHide: true });
  assert.deepEqual(JSON.parse(integrity.stdout).helpers, ['native', 'ocr', 'clipboard', 'takeover']);
  const cases = [
    ['exact-write', 'restored', {}],
    ['missing-lease-marker', 'unowned', { marker: 'AAAAAAAAAAAAAAAAAAAAAA==' }],
    ['new-user-write', 'unowned', { sequence: '74' }],
    ['other-window', 'unowned', { owner: '8192' }],
    ['reused-window', 'unowned', { owner: '4097', ownerPid: String(process.pid) }],
    ['changed-entropy', 'invalid', { changeSequence: true }],
    ['undecryptable', 'invalid', { damage: true }],
    ['expired', 'expired', { expire: true }],
    ['startup-sweep', 'absent', { sweep: true }],
  ];
  for (const [name, result, options] of cases) {
    const directory = path.join(root, name);
    const record = await hardKill(directory);
    const file = record.journal + '.clipboard';
    if (options.changeSequence || options.damage) {
      const bytes = await readFile(file);
      bytes[options.changeSequence ? 16 : bytes.length - 1] ^= 1;
      await writeFile(file, bytes);
    }
    if (options.expire) await run('Expire', directory, '-Journal', record.journal);
    if (options.sweep) {
      await writeFile(file + '.tmp', 'orphan staging fixture');
      await promisify(execFile)(shell, ['-NoProfile', '-Command',
        '[IO.File]::SetCreationTimeUtc($env:WCU_CLIP_FIXTURE_FILE,[DateTime]::UtcNow.AddMinutes(-6))'],
      { env: { ...env, WCU_CLIP_FIXTURE_FILE: file }, windowsHide: true });
      await run('Sweep', directory);
    }
    const recovery = await run('Recover', directory, '-Journal', record.journal, '-Marker', options.marker ?? record.marker,
      '-Sequence', options.sequence ?? '73', '-OwnerWindow', options.owner ?? '0', '-OwnerProcess', options.ownerPid ?? '0');
    assert.deepEqual(JSON.parse(recovery.stdout), { result, formats: result === 'restored' ?
      { UnicodeText: 'original clipboard fixture', 'Rich Text Format': '{\\rtf1 old format}' } : {} }, name);
    assert.deepEqual(await readdir(directory), [], 'Recovery should collect both ciphertext and ledger');
  }

  const cache = path.join(root, 'computer-use-mcp', 'native-cache');
  assert.equal((await run('Cache', root)).stdout.trim(), '42');
  await writeFile(path.join(cache, 'wcu-native-fixture.dll'), 'corrupt fixture');
  const repaired = await Promise.all(Array.from({ length: 6 }, () => run('Cache', root)));
  assert.ok(repaired.every(({ stdout }) => stdout.trim() === '42'));
  assert.equal((await readFile(path.join(root, 'compile.log'), 'utf8')).trim().split('\n').length, 2);
  assert.deepEqual((await readdir(cache)).sort(), ['wcu-native-fixture.dll', 'wcu-native-fixture.dll.sha256']);
  console.log(JSON.stringify({ gateId: 'M2-NATIVE-HARD-EXIT', hardKills: cases.length, cases: cases.map(([name]) => name),
    recovery: 'DPAPI CurrentUser', helpers: 4, concurrentCacheReaders: repaired.length, cacheRepairs: 1 }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
