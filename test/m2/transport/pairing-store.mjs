// Offline tests for http-pairings.json pairing store, ACL/lock integrity,
// --out non-overwrite private delivery, and real Broker ReadPairings / revokePrincipal interop.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHttpPairingStore } from '../../../mcp/mcp-http.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { createBrokerAdapter, resolveBrokerIdentity, revokeExistingBroker } from '../../../mcp/broker-client.mjs';

const scratch = await mkdtemp(path.join(os.tmpdir(), 'wcu-d2-pairing-'));
const checks = [];

async function check(name, fn) {
  const t0 = Date.now();
  await fn();
  checks.push({ name, passed: true, durationMs: Date.now() - t0 });
}

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

try {
  if (process.platform === 'win32') await check('pairing-lock-does-not-inherit-broad-parent-access', async () => {
    const controlRoot = path.join(scratch, 'wide-lock-root');
    await mkdir(controlRoot);
    const powershell = (filename, script) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, WCU_LOCK_TEST_PATH: filename }, encoding: 'utf8', windowsHide: true,
    }).trim();
    powershell(controlRoot, `
      $ErrorActionPreference='Stop'
      $acl=[IO.Directory]::GetAccessControl($env:WCU_LOCK_TEST_PATH)
      $users=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'Read','ContainerInherit,ObjectInherit','None','Allow'))
      [IO.Directory]::SetAccessControl($env:WCU_LOCK_TEST_PATH,$acl)
    `);
    const store = createHttpPairingStore({ controlRoot, now() {
      assert.equal(powershell(store.lockPath, `
        $ErrorActionPreference='Stop'
        $file=[IO.File]::GetAccessControl($env:WCU_LOCK_TEST_PATH)
        $parent=[IO.Directory]::GetAccessControl([IO.Path]::GetDirectoryName($env:WCU_LOCK_TEST_PATH))
        $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
        $rules=@($file.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        $parent.AreAccessRulesProtected -and ($rules.Count -eq 1) -and $sid.Equals($rules[0].IdentityReference)
      `), 'True');
      return Date.now();
    } });
    await store.pair({ label: 'Private lock' });
    assert.equal(existsSync(store.lockPath), false);
  });

  if (process.platform === 'win32') await check('pairing-revoke-retries-windows-sharing-violation', async () => {
    const controlRoot = path.join(scratch, 'busy-reader');
    const store = createHttpPairingStore({ controlRoot });
    const client = await store.pair({ label: 'Busy reader' });
    // Deny replacement for the first revoke, then release the reader shortly
    // after the second write is staged, independently of helper startup time.
    const reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $file = $env:WCU_LOCK_TEST_PATH
      $stream = [IO.File]::Open($file, 'Open', 'Read', 'Read')
      try {
        [Console]::WriteLine('locked')
        $dir = [IO.Path]::GetDirectoryName($file)
        while (![IO.File]::Exists($file + '.retry')) { Start-Sleep -Milliseconds 10 }
        while (![IO.Directory]::GetFiles($dir, '.http-pairings.json.*.tmp').Length) { Start-Sleep -Milliseconds 10 }
        Start-Sleep -Milliseconds 150
      } finally { $stream.Dispose() }
    `], { env: { ...process.env, WCU_LOCK_TEST_PATH: store.filePath }, windowsHide: true, timeout: 15000 });
    const closed = once(reader, 'close');
    try {
      const [message] = await Promise.race([once(reader.stdout, 'data'), closed]);
      assert.equal(String(message).trim(), 'locked');
      const original = readFileSync(store.filePath);
      await assert.rejects(store.revoke({ clientId: client.clientId }), error => ['EPERM', 'EACCES', 'EBUSY'].includes(error.code));
      assert.deepEqual(readFileSync(store.filePath), original);
      assert.equal(await store.isClientActive(client.clientId), true);
      assert.equal(existsSync(store.lockPath), false);
      assert.equal(readdirSync(controlRoot).some(name => name.endsWith('.tmp')), false);

      writeFileSync(store.filePath + '.retry', '');
      await store.revoke({ clientId: client.clientId });
      assert.equal((await closed)[0], 0);
      assert.equal(await store.authenticate(client.token), null);
      assert.equal(readdirSync(controlRoot).some(name => name.endsWith('.tmp')), false);
    } finally {
      if (reader.exitCode === null) reader.kill();
      await closed;
    }
  });

  // 1. Exact schema, token format, SHA-256 digest, list metadata-only, idempotent revoke
  await check('pairing-ledger-schema-and-lifecycle', async () => {
    const controlRoot = path.join(scratch, 'c1');
    let clock = 1700000000123;
    const store = createHttpPairingStore({ controlRoot, now: () => clock });

    assert.equal(store.filePath, path.join(controlRoot, 'http-pairings.json'));
    assert.equal(store.lockPath, path.join(controlRoot, 'http-pairing-locks', 'http-pairings.lock'));

    // Empty/missing ledger fails closed on authenticate, returns empty list
    assert.equal(await store.authenticate('anything'), null);
    assert.deepEqual((await store.list()).pairings, []);
    await assert.rejects(() => store.revoke({ clientId: 'missing-client' }), { code: 'WCU_HTTP_PAIRING_NOT_FOUND' });

    const paired = await store.pair({ label: 'Primary Client' });
    assert.equal(paired.ok, true);
    assert.match(paired.clientId, /^client-[a-f0-9]{24}$/);
    assert.equal(paired.label, 'Primary Client');
    assert.equal(paired.createdAt, 1700000000123);
    assert.equal(paired.revokedAt, null);
    assert.match(paired.token, /^[A-Za-z0-9_-]{43}$/); // 32 bytes unpadded base64url

    // Verify exact on-disk JSON structure
    const onDisk = JSON.parse(readFileSync(store.filePath, 'utf8'));
    assert.equal(onDisk.v, 1);
    assert.equal(onDisk.pairings.length, 1);
    assert.deepEqual(onDisk.pairings[0], {
      clientId: paired.clientId,
      label: 'Primary Client',
      tokenDigest: sha256Hex(paired.token),
      createdAt: 1700000000123,
      revokedAt: null,
    });
    if (process.platform !== 'win32') {
      assert.equal(statSync(store.filePath).mode & 0o777, 0o600);
    }

    // list() returns metadata ONLY — never token or tokenDigest
    const listed = await store.list();
    assert.equal(listed.pairings.length, 1);
    assert.deepEqual(Object.keys(listed.pairings[0]).sort(), ['clientId', 'createdAt', 'label', 'revokedAt']);
    assert.equal('token' in listed.pairings[0], false);
    assert.equal('tokenDigest' in listed.pairings[0], false);

    // authenticate succeeds for valid token, fails for altered/empty/whitespace tokens
    assert.deepEqual(await store.authenticate(paired.token), { clientId: paired.clientId });
    assert.equal(await store.authenticate(paired.token.slice(0, -1) + (paired.token.endsWith('A') ? 'B' : 'A')), null);
    assert.equal(await store.authenticate(''), null);
    assert.equal(await store.authenticate(paired.token + ' extra'), null);
    assert.equal(await store.isClientActive(paired.clientId), true);

    // Revoke persists revokedAt and is idempotent
    clock = 1700000005000;
    const rev1 = await store.revoke({ clientId: paired.clientId });
    assert.deepEqual(rev1, { clientId: paired.clientId, revokedAt: 1700000005000 });
    assert.equal(await store.authenticate(paired.token), null);
    assert.equal(await store.isClientActive(paired.clientId), false);

    clock = 1700000099999;
    const rev2 = await store.revoke({ clientId: paired.clientId });
    assert.deepEqual(rev2, { clientId: paired.clientId, revokedAt: 1700000005000 });
  });

  // 2. --out atomic private file creation, no token leak in return value, refuses overwrite
  await check('pairing-out-private-non-overwrite', async () => {
    const controlRoot = path.join(scratch, 'c2');
    const store = createHttpPairingStore({ controlRoot });
    const outFile = path.join(scratch, 'secret-pairing.json');

    const paired = await store.pair({ label: 'File Output Client', out: outFile });
    assert.equal(paired.ok, true);
    assert.equal(paired.out, outFile);
    assert.equal('token' in paired, false, 'When --out is provided, token must not be returned to stdout');
    assert.ok(existsSync(outFile));

    const written = JSON.parse(readFileSync(outFile, 'utf8'));
    assert.equal(written.clientId, paired.clientId);
    assert.equal(written.label, 'File Output Client');
    assert.match(written.token, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(await store.authenticate(written.token), { clientId: paired.clientId });

    // Refuses to overwrite existing --out file and leaves ledger & existing file intact
    await assert.rejects(
      () => store.pair({ label: 'Should Not Overwrite', out: outFile }),
      err => err.code === 'EEXIST'
    );
    assert.equal((await store.list()).pairings.length, 1);
    assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).clientId, paired.clientId);
  });

  // 3. Concurrent pair() calls serialize cleanly under http-pairings.lock
  await check('pairing-concurrent-lock-serialization', async () => {
    const controlRoot = path.join(scratch, 'c3');
    const store = createHttpPairingStore({ controlRoot });
    const results = await Promise.all([
      store.pair({ label: 'Worker-1' }),
      store.pair({ label: 'Worker-2' }),
      store.pair({ label: 'Worker-3' }),
      store.pair({ label: 'Worker-4' }),
    ]);
    const ids = new Set(results.map(r => r.clientId));
    assert.equal(ids.size, 4);
    const listed = await store.list();
    assert.equal(listed.pairings.length, 4);
    for (const r of results) {
      assert.deepEqual(await store.authenticate(r.token), { clientId: r.clientId });
    }
  });

  // 4. Corrupt JSON, duplicate keys, invalid version fail closed
  await check('pairing-fail-closed-on-corruption', async () => {
    const controlRoot = path.join(scratch, 'c4');
    const store = createHttpPairingStore({ controlRoot });
    const paired = await store.pair({ label: 'Good Client' });
    assert.deepEqual(await store.authenticate(paired.token), { clientId: paired.clientId });

    // Corrupt JSON
    writeFileSync(store.filePath, '{not valid json', 'utf8');
    assert.equal(await store.authenticate(paired.token), null);
    assert.equal(await store.isClientActive(paired.clientId), false);
    await assert.rejects(() => store.list(), { code: 'WCU_HTTP_PAIRING_CORRUPT' });

    // Duplicate keys rejected
    const dupJson = `{"v":1,"v":1,"pairings":[{"clientId":"${paired.clientId}","label":"X","tokenDigest":"${sha256Hex(paired.token)}","createdAt":0,"revokedAt":null}]}`;
    writeFileSync(store.filePath, dupJson, 'utf8');
    assert.equal(await store.authenticate(paired.token), null);

    // Unsupported version rejected
    writeFileSync(store.filePath, JSON.stringify({
      v: 2,
      pairings: [{ clientId: paired.clientId, label: 'X', tokenDigest: sha256Hex(paired.token), createdAt: 0, revokedAt: null }],
    }), 'utf8');
    assert.equal(await store.authenticate(paired.token), null);
  });

  // 5. Real Broker interop: Broker validates our http-pairings.json ACL/schema and enforces revokePrincipal
  await check('pairing-broker-interop-and-revoke-principal', async () => {
    const dataDir = path.join(scratch, 'broker-interop');
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_DATA_DIR: dataDir,
      WCU_BROKER_FIXTURE_ROOT: dataDir,
      WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
      WCU_RUN_LIVE_DESKTOP: '0',
      WCU_COMPUTER_USE_ENABLED: '0',
      WCU_BROWSER_ENABLED: '0',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_INDICATOR: '0',
      WCU_BROWSER_LANE: 'off',
    };
    const startup = loadStartup({ argv: [], env });
    const identity = await resolveBrokerIdentity({ env, powershell: startup.powershell || undefined });
    const store = createHttpPairingStore({ controlRoot: startup.paths.controlRoot, env });

    const activeClient = await store.pair({ label: 'Broker Active HTTP Client' });
    const revokedClient = await store.pair({ label: 'Broker Revoked HTTP Client' });
    await store.revoke({ clientId: revokedClient.clientId });

    const configProvider = {
      current: () => ({
        config: startup.config,
        settings: startup.settings,
        workMode: startup.workMode,
        env: {},
        revision: 1,
      }),
      subscribe: () => () => {},
    };
    const activeAdapter = createBrokerAdapter({
      startup,
      identity,
      configProvider,
      transportInfo: {
        transport: 'http-legacy',
        principal: `http-client:${activeClient.clientId}`,
        connectionId: 'conn-http-active',
      },
      env,
    });
    const adminAdapter = createBrokerAdapter({
      startup,
      identity,
      configProvider,
      role: 'local-management',
      transportInfo: {
        transport: 'local-control',
        principal: `local-user:${identity.identityKey}`,
        connectionId: 'conn-mgmt',
      },
      env,
    });
    try {
      // Active paired HTTP client starts & registers with real Broker (proves Win32 SID DACL + canonical JSON interop)
      const attached = await activeAdapter.attach();
      assert.ok(Number.isSafeInteger(attached.brokerGeneration) && attached.brokerGeneration >= 1);

      // Revoked client is rejected by Broker on register
      const revokedAdapter = createBrokerAdapter({
        startup,
        identity,
        configProvider,
        transportInfo: {
          transport: 'http-legacy',
          principal: `http-client:${revokedClient.clientId}`,
          connectionId: 'conn-http-revoked',
        },
        env,
      });
      await assert.rejects(() => revokedAdapter.attach(), { code: 'WCU_BROKER_SCOPE' });
      await revokedAdapter.close().catch(() => {});

      // Exercise the explicit Broker notification while the channel is active.
      // The revoked-client check above covers the persisted ledger independently.
      const revRes = await revokeExistingBroker({
        startup,
        identity,
        env,
        principal: `http-client:${activeClient.clientId}`,
      });
      assert.equal(revRes.closedChannels, 1);
      await store.revoke({ clientId: activeClient.clientId });
    } finally {
      await activeAdapter.close().catch(() => {});
      await adminAdapter.shutdown().catch(() => {});
      await adminAdapter.close().catch(() => {});
    }
  });

  console.log(JSON.stringify({ suite: 'm2-transport-pairing-store', passed: true, checks }, null, 2));
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
