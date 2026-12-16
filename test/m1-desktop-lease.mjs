import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { DesktopArbiter } from '../mcp/desktop-arbiter.mjs';
import { STOPPED } from '../mcp/stop-ledger.mjs';

const busy = /COMPUTER_USE_BUSY/;
const cancelled = /COMPUTER_USE_CANCELLED/;
const timedOut = /COMPUTER_USE_DESKTOP_LOCK_TIMEOUT/;
const interrupted = /COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED/;
const fixtureTarget = { desktop: 'background', desktopName: 'Wincu-' + 'a'.repeat(32) };
process.env.NODE_ENV = 'test';

async function runPeer(controlRoot, fixture) {
  let arbiter = new DesktopArbiter({ controlRoot, fixture });
  const requests = new Map();
  const consents = new Map();
  const stdin = process.send ? undefined : createInterface({ input:process.stdin, crlfDelay:Infinity });
  const handle = async message => {
    const { call, id, options = {} } = message;
    const send = data => {
      if (stdin) process.stdout.write(JSON.stringify({ id, ...data }) + '\n');
      else if (process.connected) process.send({ id, ...data });
    };
    try {
      if (call === 'close') { await arbiter.close(); if (stdin) stdin.close(); else process.disconnect(); return; }
      if (call === 'reset_idle') {
        assert.equal(requests.size, 0);
        assert.equal(consents.size, 0);
        await arbiter.close();
        arbiter = new DesktopArbiter({ controlRoot, fixture });
        await Promise.all([arbiter.queryBusy(), arbiter.stop.start()]);
        send({ result: true });
        return;
      }
      if (call === 'busy') { send({ result: await arbiter.queryBusy() }); return; }
      if (call === 'input_state') { send({ result: await arbiter.inputState() }); return; }
      if (call === 'clear_consent') { send({ result: await consents.get(message.attempt)(message.attempt, { closed:true }) }); return; }
      if (call === 'warm') { send({ result: await arbiter.stop.start() }); return; }
      if (call === 'cancel') { requests.get(id).controller.abort(new Error('COMPUTER_USE_CANCELLED')); return; }
      if (call === 'unhold') { requests.get(id).unhold(); return; }
      if (call === 'crash') {
        const previous = arbiter.native.child;
        previous.kill();
        if (message.restart) {
          // Request another start in the same tick, before the old close event.
          const starts = await Promise.all(Array.from({ length: 8 }, () => arbiter.native.start()));
          send({ result: { replaced: arbiter.native.child !== previous, shared: new Set(starts).size === 1 } });
        }
        return;
      }
      if (call === 'browser_consent') {
        const release = Promise.withResolvers();
        const controller = new AbortController();
        requests.set(id, { controller, unhold: release.resolve });
        try {
          const result = await arbiter.runBrowserConsent({ signal: controller.signal, deadline: Date.now() + (options.timeoutMs ?? 8000) },
            { pid: process.pid, app: 'fixture', trigger(dispatched) {
              dispatched();
              send({ event: 'triggered' });
              return release.promise.then(() => {
                if (options.reject) throw new Error('fixture browser rejected consent');
                return { connected: true };
              });
            } });
          send({ result });
        } finally { requests.delete(id); }
        return;
      }
      if (call === 'publish') { send({ result: await arbiter.stop.publish('test') }); return; }
      if (call === 'resume') { send({ result: await arbiter.stop.resume(message.generation) }); return; }
      const controller = new AbortController();
      let unhold;
      const hold = new Promise(resolve => { unhold = resolve; });
      requests.set(id, { controller, unhold });
      const result = await arbiter.runTransaction(options.background ? fixtureTarget : 'current', options.mode ?? 'read', {
        signal: controller.signal,
        timeoutMs: options.timeoutMs ?? 15000,
        desktopQueueTimeoutMs: options.queueTimeoutMs,
        desktopContentionMode: options.failFast ? 'fail_fast' : undefined,
        notifyProgress: () => send({ event: 'waiting' }),
        revalidate: options.revalidate === undefined ? undefined : async tx => {
          send({ event: 'revalidate', before: tx.observedWriteGeneration, current: tx.writeGeneration });
          return options.revalidate;
        },
      }, async tx => {
        send({ event: 'granted', generation: tx.generation, cancelEvent: tx.cancelEvent, owner: tx.owner });
        if (options.barrier) {
          const before = tx.generation;
          await tx.withBatchBarrier(async () => { send({ event:'barrier' }); await hold; }, async () => true);
          assert(tx.generation > before);
        }
        if (options.protect) {
          await tx.protectConsent(options.protect, tx.owner);
          await tx.markConsentWaiting(options.protect);
          consents.set(options.protect, tx.clearConsent);
        }
        if (options.hold) await hold;
        return tx.dispatch(options.mode === 'write' || options.mode === 'batch' ? 'fixture_write' : 'fixture_read', {
          milliseconds: options.milliseconds ?? 45, unresponsive: options.unresponsive,
          skipJournal: options.skipJournal,
        });
      });
      send({ result });
    } catch (error) {
      send({ error: error.message });
    } finally {
      if (call === 'run') requests.delete(id);
    }
  };
  if (stdin) stdin.on('line', line => void handle(JSON.parse(line)));
  else process.on('message', handle);
}
function peer(controlRoot, fixture, wslNode) {
  const args = ['--peer', controlRoot, fixture];
  const toWsl = file => '/mnt/' + file[0].toLowerCase() + file.slice(2).replaceAll('\\', '/');
  const child = wslNode ? spawn('wsl.exe', [
    '-d', process.env.WCU_TEST_WSL_DISTRO ?? 'Ubuntu', '--exec', wslNode, toWsl(import.meta.filename), ...args,
  ], { stdio:['pipe','pipe','inherit'], windowsHide:true }) :
    fork(import.meta.filename, args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  const send = message => wslNode ? child.stdin.write(JSON.stringify(message) + '\n') : child.send(message);
  const exited = once(child, 'exit');
  let next = 0;
  const pending = new Map();
  const onMessage = message => {
    const entry = pending.get(message.id);
    if (!entry) return;
    if (message.event) {
      entry.events.set(message.event, message);
      entry.wake.get(message.event)?.(message);
    } else {
      pending.delete(message.id);
      if (message.error) { entry.origin.message = message.error; entry.reject(entry.origin); }
      else entry.resolve(message.result);
    }
  };
  if (wslNode) createInterface({input:child.stdout,crlfDelay:Infinity}).on('line', line => onMessage(JSON.parse(line)));
  else child.on('message',onMessage);
  exited.then(([code]) => {
    for (const entry of pending.values()) entry.reject(new Error('Fixture frontend exited: ' + code));
    pending.clear();
  });
  function call(verb, data) {
    const id = ++next;
    const events = new Map();
    const wake = new Map();
    const origin = new Error();
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, events, wake, origin });
      send({ id, call: verb, ...data });
    });
    result.catch(() => {});
    return {
      result, events,
      send: action => send({ id, call: action }),
      wait: name => events.get(name) ?? Promise.race([
        new Promise(resolve => wake.set(name, resolve)),
        result.then(() => { throw Error('Fixture completed before ' + name); }),
        delay(5000, undefined, { ref: false }).then(() => { throw Error('Fixture did not send ' + name); }),
      ]),
    };
  }
  return {
    child, exited, call,
    run: options => call('run', { options }),
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        send({ call: 'close' });
        if (wslNode) child.stdin.end();
      }
      return exited;
    },
  };
}
async function oldHolder(fixture) {
  const name = 'Local\\WCU-Test-Input-' + fixture;
  const command = [
    '$mutex=[Threading.Mutex]::new($false,$env:WCU_FIXTURE_MUTEX)',
    'if (-not $mutex.WaitOne(3000)) { exit 2 }',
    'try { [Console]::WriteLine("ready"); [void][Console]::ReadLine() } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }',
  ].join('\n');
  const powershell = process.env.WINDOWS_CU_POWERSHELL ?? 'powershell.exe';
  const child = spawn(powershell, ['-NoProfile','-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    env: { ...process.env, WCU_FIXTURE_MUTEX: name }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(child, 'exit');
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error('Legacy holder did not start'); })]);
  return { async close() { child.stdin.end(); await exited; } };
}

async function main() {
  const started = performance.now();
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-desktop-fixture-'));
  const fixture = randomBytes(16).toString('hex');
  const session = path.join(root, 'computer-use-mcp-control-' + fixture);
  const wslNode = process.env.WCU_TEST_WSL_NODE;
  const peers = Array.from({ length: 4 }, (_, i) => peer(root, fixture, i === 3 ? wslNode : undefined));
  const [a,b,c,d] = peers;
  // Keep the four frontends alive, but release a completed scenario's worker
  // as soon as its owner is idle. The other peers may still be in the queue.
  async function retireAfter(client, result) {
    const value = await result;
    assert.equal(await client.call('reset_idle').result, true);
    assert.throws(() => process.kill(value.pid, 0), { code: 'ESRCH' });
    return value;
  }
  try {
    await Promise.all(peers.flatMap(p => [p.call('busy').result, p.call('warm').result]));
    const draws = await Promise.all(peers.map((p, i) => {
      const draw = p.run({ background: i % 2 === 1, milliseconds: 90 });
      return p === a ? draw.result : retireAfter(p, draw.result);
    }));
    const ordered = draws.toSorted((x, y) => x.started - y.started);
    for (let i = 1; i < ordered.length; i++) assert(ordered[i - 1].finished <= ordered[i].started, 'Fixture executions overlapped');
    assert.equal(new Set(ordered.map(result => result.pid)).size, 4);
    assert.deepEqual(draws.map(result => result.background), [false, true, false, true]);

    const reader = a.run({ hold: true });
    await reader.wait('granted');
    const queuedRead = b.run({});
    await queuedRead.wait('waiting');
    const queuedWrite = c.run({ mode: 'write', revalidate: true });
    await queuedWrite.wait('waiting');
    assert.deepEqual(await a.call('busy').result, {busy:true, queued:2, mode:'read', writeGeneration:0, pendingNativeConsent:false});
    assert.equal((await c.call('input_state').result).action,'input_state');
    await assert.rejects(d.run({ mode: 'write' }).result, busy);
    await assert.rejects(d.run({ failFast: true }).result, busy);
    await assert.rejects(d.run({ mode: 'batch' }).result, busy);
    const expiring = d.run({ queueTimeoutMs: 120 });
    await expiring.wait('waiting');
    await assert.rejects(expiring.result, timedOut);
    reader.send('unhold');
    const [readResult, writeResult] = await Promise.all([
      retireAfter(b, queuedRead.result), retireAfter(c, queuedWrite.result), reader.result,
    ]);
    assert(readResult.finished <= writeResult.started);
    assert.equal(writeResult.legacyInputHeld, true);
    assert(queuedWrite.events.has('revalidate'));

    const staleRead = a.run({ hold: true });
    await staleRead.wait('granted');
    const stale = d.run({ mode: 'write', revalidate: false });
    await stale.wait('waiting');
    staleRead.send('unhold');
    await staleRead.result;
    await assert.rejects(stale.result, busy);
    assert(!stale.events.has('granted'));
    await d.call('reset_idle').result;

    const atCapacity = a.run({ hold:true });
    await atCapacity.wait('granted');
    const queuedReaders = Array.from({ length:8 }, () => b.run({}));
    await Promise.all(queuedReaders.map(call => call.wait('waiting')));
    await assert.rejects(d.run({}).result,busy);
    const special = c.run({ mode:'approval' });
    await special.wait('waiting');
    for (const call of queuedReaders) call.send('cancel');
    await Promise.all(queuedReaders.map(call => assert.rejects(call.result,cancelled)));
    atCapacity.send('unhold');
    await Promise.all([atCapacity.result,special.result]);

    const priorRead = a.run({ hold: true });
    await priorRead.wait('granted');
    const batch = b.run({ mode:'batch', barrier:true, revalidate:true });
    await batch.wait('waiting');
    priorRead.send('unhold');
    await priorRead.result;
    await batch.wait('barrier');
    await assert.rejects(d.run({}).result, busy);
    assert.equal((await a.call('busy').result).mode, 'batch');
    await c.run({ mode:'approval', failFast:true, queueTimeoutMs:0 }).result;
    batch.send('unhold');
    await retireAfter(b, batch.result);

    const attempt = randomBytes(16).toString('hex');
    await c.run({ mode:'approval', protect:attempt }).result;
    assert.equal((await a.call('busy').result).pendingNativeConsent,true);
    await a.run({}).result;
    await assert.rejects(a.run({ mode:'write' }).result,busy);
    assert.equal((await c.call('clear_consent',{ attempt }).result).cleared,false, 'A close claim cannot remove a live native owner');
    const replacement = c.call('crash', { restart: true });
    async function waitForConsentClose() {
      const deadline = performance.now() + 5000;
      while ((await a.call('busy').result).pendingNativeConsent) {
        assert.ok(performance.now() < deadline, 'Native consent did not clear after window or owner exit');
        await delay(50);
      }
    }
    await waitForConsentClose();
    assert.deepEqual(await replacement.result, { replaced: true, shared: true });

    const consentWindows = path.join(session, 'consent-windows.txt');
    await writeFile(consentWindows, '101');
    const accepted = c.call('browser_consent');
    await accepted.wait('triggered');
    await writeFile(consentWindows, '202');
    const consentAcceptedAt = performance.now();
    accepted.send('unhold');
    await accepted.result;
    assert.ok(performance.now() - consentAcceptedAt < 2000, 'successful consent releases before native watchdog');
    assert.equal((await a.call('busy').result).pendingNativeConsent, true, 'A successful connection leaves a still-visible consent marked');
    await writeFile(consentWindows, '101');
    await waitForConsentClose();
    await a.run({ mode: 'write' }).result;

    await writeFile(consentWindows, '101');
    const browserConsent = c.call('browser_consent');
    await browserConsent.wait('triggered');
    for (let attempts = 0; ; attempts++) {
      const status = await a.call('busy').result;
      assert.equal(status.pendingNativeConsent, true);
      if (!status.busy) break;
      assert(attempts < 100, 'browser consent held the physical desktop lease');
      await delay(10);
    }
    await a.run({ mode: 'read' }).result;
    await assert.rejects(a.run({ mode: 'write' }).result, busy);
    await writeFile(consentWindows, '');
    browserConsent.send('cancel');
    await assert.rejects(browserConsent.result, cancelled);
    assert.equal((await a.call('busy').result).pendingNativeConsent, false);

    for (const options of [{ reject: true }, { timeoutMs: 1500 }]) {
      await writeFile(consentWindows, '101');
      const refused = c.call('browser_consent', { options });
      await refused.wait('triggered');
      await writeFile(consentWindows, '101,202');
      assert.equal((await a.call('busy').result).pendingNativeConsent, true);
      await assert.rejects(a.run({ mode: 'write' }).result, busy);
      if (options.reject) refused.send('unhold');
      await assert.rejects(refused.result, options.reject ? /fixture browser rejected consent/ : /BROWSER_TIMEOUT/);
      assert.equal((await a.call('busy').result).pendingNativeConsent, true, 'The watchdog cannot clear a still-visible consent');
      await writeFile(consentWindows, '');
      await waitForConsentClose();
      await a.run({ mode: 'write' }).result;
    }

    const legacy = await oldHolder(fixture);
    try {
      await assert.rejects(c.run({ mode: 'write' }).result, busy);
      assert.equal((await c.run({ mode: 'write', background:true }).result).legacyInputHeld, false);
    } finally { await legacy.close(); }

    const local = a.run({ mode: 'write', milliseconds: 5000 });
    await local.wait('granted');
    const journal = async () => (await readdir(session)).find(file => file.endsWith('.fixture'));
    const waitForJournal = async () => {
      for (let i = 0; i < 200; i++) { const found = await journal(); if (found) return found; await delay(10); }
      throw Error('Fixture journal was not written');
    };
    const localJournal = await waitForJournal();
    const oldPid = Number(await readFile(path.join(session, localJournal), 'utf8'));
    const queuedCancel = b.run({});
    await queuedCancel.wait('waiting');
    queuedCancel.send('cancel');
    await assert.rejects(queuedCancel.result, cancelled);
    const cancelAt = performance.now();
    local.send('cancel');
    await assert.rejects(local.result, cancelled);
    const cleanupMs = performance.now() - cancelAt;
    assert(cleanupMs < 2000);
    assert.equal(await journal(), undefined);
    assert.notEqual((await a.run({ mode: 'write' }).result).pid, oldPid, 'Cancelled worker was not retired');

    const working = a.run({ mode: 'write', milliseconds: 5000 });
    await working.wait('granted');
    await waitForJournal();
    const queued = b.run({});
    await queued.wait('waiting');
    const approval = c.run({ mode: 'approval' });
    await approval.wait('waiting');
    const published = await d.call('publish').result;
    await Promise.all([working, queued, approval].map(item => assert.rejects(item.result, { message: STOPPED })));
    assert.equal(await journal(), undefined);
    assert.equal((await d.call('resume', { generation: published.stopGeneration }).result).accepted, true);

    // Another peer can submit work immediately after an explicit resume, even
    // when its desktop coordinator has not polled the updated ledger yet.
    for (let round = 0; round < 3; round++) {
      const stopped = await d.call('publish').result;
      await assert.rejects(a.run({}).result, { message: STOPPED });
      assert.equal((await d.call('resume', { generation: stopped.stopGeneration - 1 }).result).accepted, false);
      await assert.rejects(b.run({}).result, { message: STOPPED });
      assert.equal((await d.call('resume', { generation: stopped.stopGeneration }).result).accepted, true);
      await a.run({}).result;
    }

    const crash = a.run({ mode: 'write', milliseconds: 10000, unresponsive:true });
    await crash.wait('granted');
    const crashJournal = await waitForJournal();
    const crashPid = Number(await readFile(path.join(session, crashJournal), 'utf8'));
    crash.send('crash');
    await assert.rejects(crash.result, /COMPUTER_USE_NATIVE_CONTROL_DISCONNECTED/);
    // Recovery runs under both Windows mutexes, after the Job's worker exits.
    await assert.rejects(b.run({ mode: 'write' }).result, interrupted);
    assert.equal(await journal(), undefined);
    assert.throws(() => process.kill(crashPid, 0), { code:'ESRCH' });
    await b.run({ mode: 'write' }).result;
    assert.equal((await c.call('busy').result).busy, false);

    // Drop every coordinator handle. The next mutex will be created afresh
    // and still needs to recover the persisted dispatch record.
    await Promise.all([b,c,d].map(p => p.close()));
    const beforeCrash = (await a.call('busy').result).writeGeneration;
    const unlogged = a.run({ mode:'write', milliseconds:10000, unresponsive:true, skipJournal:true });
    await unlogged.wait('granted');
    for (let i = 0; (await a.call('busy').result).writeGeneration <= beforeCrash; i++) {
      assert(i < 200, 'Fixture worker did not reach the write boundary');
      await delay(10);
    }
    assert.equal(await journal(),undefined);
    unlogged.send('crash');
    await assert.rejects(unlogged.result,/COMPUTER_USE_NATIVE_CONTROL_DISCONNECTED/);
    await a.close();
    const restarted = peer(root,fixture);
    peers.push(restarted);
    await assert.rejects(restarted.run({ mode:'write', revalidate:true }).result,interrupted);
    await restarted.run({ mode:'write' }).result;

    console.log(JSON.stringify({
      passed:true, fixtureMatrix:['C-055','C-074','C-156','C-165','C-178'],
      environment:`${os.platform()} ${os.release()}`, node:process.version,
      durationMs:Math.round(performance.now() - started), nativeCoordinators:4,
      wslFrontends:wslNode ? 1 : 0,
      maxSimultaneousExecutors:1, cancelledWorkerCleanupMs:Math.round(cleanupMs),
      legacyInputLock:true, workerJobCrashRecovery:true, mutexRecreationRecovery:true, nativeFixtureOnly:true,
    }));
  } finally {
    await Promise.all(peers.map(p => p.close()));
    await rm(root, { recursive:true, force:true, maxRetries:3 });
  }
}

if (process.argv[2] === '--peer') await runPeer(process.argv[3], process.argv[4]);
else await main();
