// Exercise the production stdio cancellation path and the real per-transaction
// event. Only the final PowerShell worker is a fixture. It cannot send input.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './mcp-test-client.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-cancel-event-'));
let client;
try {
  for (const entry of ['mcp', 'scripts', 'extension', 'extension-host', 'package.json']) {
    await cp(new URL('../' + entry, import.meta.url), path.join(root, entry), { recursive: true });
  }
  const quoted = root.replaceAll("'", "''");
  await writeFile(path.join(root, 'scripts/windows-uia.ps1'), `param(
    [switch]$Persistent, [switch]$Arbitrated, [string]$ArbitrationFixture, [switch]$StateProbe)
$ErrorActionPreference='Stop'
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while ($null -ne ($line=[Console]::ReadLine())) {
  $r=$line|ConvertFrom-Json
  $reply=@{id=$r.id;ok=$true;pid=$PID}
  if ($r.arbitration -eq 'prepare') { $eventName=$r.event }
  elseif ($r.arbitration -eq 'finish') { $eventName=$null }
  elseif ($r.action -eq 'type_text') {
    if (-not $Arbitrated -or -not $ArbitrationFixture -or -not $eventName) { throw 'Missing transaction event' }
    $event=[Threading.EventWaitHandle]::OpenExisting($eventName)
    [IO.File]::WriteAllText('${quoted}\\started','started')
    try { $cancelled=$event.WaitOne(8000) }
    finally {
      $event.Dispose()
      [IO.File]::WriteAllText('${quoted}\\released',[string]$cancelled)
    }
    $reply.ok=$false
    $reply.error='COMPUTER_USE_CANCELLED'
  }
  [Console]::WriteLine(($reply|ConvertTo-Json -Compress))
}`);
  const configFile = path.join(root, 'config.json');
  await writeFile(configFile, JSON.stringify({ browser: { enabled: false }, policy: { approvalMode: 'full-access' } }));
  client = new McpTestClient(process.execPath, [path.join(root, 'mcp/server.mjs')], {
    env: { ...process.env, NODE_ENV: 'test', WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
      WCU_CONFIG_FILE: configFile, WCU_DATA_DIR: root, WCU_BROKER_MODE: 'off', WCU_TEST_NO_TAKEOVER: '1' },
  });
  await client.init(15000);
  const requestId = client.next;
  const active = client.request('tools/call', {
    name: 'windows_computer_use_type_text', arguments: { text: 'fixture', method: 'sendinput' },
  }, 30000);
  const deadline = Date.now() + 20000;
  while (true) {
    try { await readFile(path.join(root, 'started')); break; } catch {}
    if (Date.now() > deadline) throw Error('Fixture did not start: ' + client.stderr);
    await Promise.race([delay(20), active.then(result => { throw Error('Unexpected early response: ' + JSON.stringify(result)); })]);
  }
  const started = Date.now();
  client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }) + '\n');
  const result = await active;
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /COMPUTER_USE_CANCELLED/);
  assert.equal(await readFile(path.join(root, 'released'), 'utf8'), 'True');
  assert(Date.now() - started < 1500, 'Cancellation event did not interrupt input promptly');
  console.log(JSON.stringify({ passed: true, cancellationEventInterruptsInFlightInput: true, cleanupRan: true,
    elapsedMs: Date.now() - started, physicalInputSent: false }));
} finally {
  await client?.closeAsync(5000);
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
