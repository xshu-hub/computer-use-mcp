import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createStubPythonSite, makeSyntheticPng } from './fixture.mjs';
import {
  createBrokerAdapter,
  createDirectAdapter,
  posixIdentity,
  probeWindowsIdentity,
} from '../../../mcp/broker-client.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { resolveDataPaths } from '../../../mcp/data-paths.mjs';
import {
  LocalVisualParser,
  VisualControls,
} from '../../../mcp/visual-controls.mjs';
import {
  VISION_ERROR_CODES,
  createBrokerVisionParser,
  createDomain,
  createHostImageStore,
} from '../../../mcp/vision-broker-domain.mjs';

process.env.NODE_ENV = 'test';

function makeFakeSpawn() {
  const spawned = [];
  const run = (python, args, opts) => {
    const child = new EventEmitter();
    child.pid = 70000 + spawned.length;
    child.exitCode = null;
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    const calls = [];
    let buf = '';
    child.stdin.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        calls.push({
          req,
          reply(obj) {
            child.stdout.write(JSON.stringify(obj) + '\n');
          },
        });
      }
    });
    child.kill = () => {
      if (child.exitCode !== null) return;
      child.exitCode = 1;
      child.emit('exit', 1);
      child.emit('close', 1);
    };
    spawned.push({ python, args, env: opts?.env, child, calls });
    return child;
  };
  return { run, spawned };
}

function makeServices({ vision = { enabled: true, fallbackMode: 'auto' }, concurrency = {}, controlRoot, desktopSpy } = {}) {
  let snapshot = {
    revision: 1,
    workMode: 'quiet',
    config: { vision, concurrency },
    settings: { visualControlsEnabled: Boolean(vision.enabled), visualFallbackMode: vision.fallbackMode ?? 'auto' },
    env: {},
  };
  const listeners = new Set();
  return {
    services: {
      identity: { platform: process.platform, identityKey: 'a'.repeat(32) },
      paths: { controlRoot, dataRoot: controlRoot, nativeCacheDir: controlRoot },
      direct: true,
      config: {
        current: () => snapshot,
        revision: () => snapshot.revision,
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      },
      stopBus: {
        snapshot: () => ({ seq: 1, stopGeneration: 1, latched: false, cooldownUntilMs: 0 }),
        subscribe: () => () => {},
        admit: async () => ({ seq: 1, stopGeneration: 1, latched: false, cooldownUntilMs: 0 }),
        check: async () => ({ seq: 1, stopGeneration: 1, latched: false, cooldownUntilMs: 0 }),
      },
      desktop: {
        runTransaction: (...args) => { desktopSpy?.('runTransaction', args); throw new Error('Desktop lock must not be touched by vision'); },
        tryAcquire: (...args) => { desktopSpy?.('tryAcquire', args); throw new Error('Desktop lock must not be touched by vision'); },
        runBrowserConsent: (...args) => { desktopSpy?.('runBrowserConsent', args); throw new Error('Desktop lock must not be touched by vision'); },
        queryBusy: () => false,
        generation: () => 1,
        waitForSafeMoment: (...args) => { desktopSpy?.('waitForSafeMoment', args); throw new Error('Desktop lock must not be touched by vision'); },
      },
      now: () => performance.now(),
      emit: () => {},
    },
    pushConfig(next) {
      snapshot = { ...snapshot, revision: snapshot.revision + 1, ...next };
      for (const fn of listeners) fn(snapshot);
    },
  };
}

async function execDomain(domain, op, payload, ctx) {
  const prepared = await domain.prepare(op, payload, ctx);
  try {
    return await prepared.invoke();
  } finally {
    await prepared.release();
  }
}

function makeCtx(overrides = {}) {
  return {
    principal: 'local-user:test',
    connectionId: 'conn-1',
    browserSession: null,
    requestId: 'req-' + Math.random().toString(16).slice(2),
    turnId: 'turn-1',
    trustedTurn: true,
    configRevision: 1,
    stopGeneration: 1,
    deadlineMs: Date.now() + 30_000,
    deadlineMonoMs: performance.now() + 30_000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Part 1: Unit tests for vision-broker-domain (validation, FIFO, imageRef,
// cancellation, expiry, closeScope, applyConfig, desktop-lock decoupling)
// ---------------------------------------------------------------------------
async function testDomainUnit(root) {
  const pngA = makeSyntheticPng(40, 30, 10, 200);
  const pngB = makeSyntheticPng(40, 30, 50, 120);
  const base64A = pngA.toString('base64');
  const base64B = pngB.toString('base64');
  const desktopTouches = [];
  const controlRoot = path.join(root, 'unit-control');
  await mkdir(controlRoot, { recursive: true });

  // 1a. Disabled vision rejects parse & image.stage but permits status & health.
  {
    const { services } = makeServices({ vision: { enabled: false, fallbackMode: 'auto' }, controlRoot });
    const domain = await createDomain(services);
    try {
      const ctx = makeCtx();
      await assert.rejects(
        execDomain(domain, 'parse', {
          backendKey: 'local-windows',
          image: { kind: 'base64', data: base64A },
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imageScale: 1,
          knownControls: [],
          words: [],
          mode: 'auto',
        }, ctx),
        err => err.code === VISION_ERROR_CODES.DISABLED,
      );
      await assert.rejects(
        execDomain(domain, 'image.stage', { data: base64A }, ctx),
        err => err.code === VISION_ERROR_CODES.DISABLED,
      );
      const st = await execDomain(domain, 'status', { backendKey: 'local-windows' }, ctx);
      assert.deepEqual(st, { running: false, queued: 0, parserGeneration: 0 });
      const health = await execDomain(domain, 'health', {}, ctx);
      assert.equal(health.ok, true);
      assert.equal(health.enabled, false);
      assert.equal(health.fallbackMode, 'auto');

      // Changing fallbackMode while disabled is hot-applicable (not restartRequired).
      const hotDisabled = await domain.applyConfig({
        config: { vision: { enabled: false, fallbackMode: 'explicit' } },
        settings: {},
        env: {},
      });
      assert.deepEqual(hotDisabled.restartRequired, []);
      assert.equal((await execDomain(domain, 'health', {}, ctx)).fallbackMode, 'explicit');

      // Enabling vision while changing fallbackMode requires restart for both keys.
      const enableChange = await domain.applyConfig({
        config: { vision: { enabled: true, fallbackMode: 'auto' } },
        settings: {},
        env: {},
      });
      assert.deepEqual(enableChange.restartRequired, ['vision.enabled', 'vision.fallbackMode']);
      assert.equal((await execDomain(domain, 'health', {}, ctx)).enabled, false);
    } finally {
      await domain.dispose();
    }
  }

  // 1b. Enabled domain: roundtrip, validation errors, FIFO, queue full, abort,
  // expiry, closeScope, imageRef zero-leak, multi-backend isolation, applyConfig.
  {
    const { run, spawned } = makeFakeSpawn();
    const { services } = makeServices({
      vision: { enabled: true, fallbackMode: 'auto', python: 'fake-py-1', device: 'auto' },
      concurrency: { visionMaxWaiters: 2 },
      controlRoot,
      desktopSpy: (fn) => desktopTouches.push(fn),
    });
    const imageStoreDir = path.join(root, 'unit-images');
    const domain = await createDomain(services, { run, imageStoreDir });
    const ctx1 = makeCtx({ connectionId: 'conn-1' });
    const ctx2 = makeCtx({ connectionId: 'conn-2' });

    try {
      // Full parameter roundtrip with region, knownControls, words, device:'cuda'.
      const p1 = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64A },
        bounds: { x: 100, y: 50, width: 400, height: 300 },
        imageScale: 0.5,
        region: [0.1, 0.2, 0.9, 0.8],
        knownControls: [[0.1, 0.1, 0.2, 0.2]],
        words: [{ text: 'Search', box: [0.2, 0.2, 0.4, 0.3] }],
        mode: 'explicit',
      }, ctx1);

      await delay(10);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].calls.length, 1);
      assert.deepEqual(spawned[0].calls[0].req.region, [0.1, 0.2, 0.9, 0.8]);
      assert.deepEqual(spawned[0].calls[0].req.controls, [[0.1, 0.1, 0.2, 0.2]]);
      assert.deepEqual(spawned[0].calls[0].req.words, [{ text: 'Search', box: [0.2, 0.2, 0.4, 0.3] }]);
      assert.equal(spawned[0].calls[0].req.image, base64A);
      spawned[0].calls[0].reply({
        controls: [{ bbox: [0.2, 0.3, 0.4, 0.5], name: 'Search', source: 'vision', labelSource: 'windowsGlyph' }],
        device: 'cuda',
      });
      const r1 = await p1;
      assert.equal(r1.device, 'cuda');
      assert.equal(r1.parserGeneration, 1);
      assert.equal(r1.controls.length, 1);
      assert.equal(r1.controls[0].name, 'Search');
      assert.equal(desktopTouches.length, 0, 'Pure pixel parse must never acquire desktop lock');

      // Stable error codes: out-of-bounds / invalid regions.
      for (const badRegion of [
        [-0.1, 0, 0.5, 0.5],
        [0, 0, 1.1, 0.5],
        [0.6, 0.2, 0.4, 0.8],
        [0.2, 0.5, 0.8, 0.5],
        [0.1, 0.1, 0.1001, 0.5], // rounds to empty px on 40x30 image
        [0, 0, 1],
        [NaN, 0, 1, 1],
      ]) {
        await assert.rejects(
          execDomain(domain, 'parse', {
            backendKey: 'local-windows',
            image: { kind: 'base64', data: base64A },
            bounds: { x: 0, y: 0, width: 400, height: 300 },
            imageScale: 1,
            region: badRegion,
            knownControls: [],
            words: [],
            mode: 'auto',
          }, ctx1),
          err => err.code === VISION_ERROR_CODES.INVALID_REGION,
          `Expected WCU_VISION_INVALID_REGION for ${JSON.stringify(badRegion)}`,
        );
      }

      // Stable error codes: corrupt / non-PNG / bad CRC / truncated / invalid base64.
      const badCrcPng = Buffer.from(pngA);
      badCrcPng[badCrcPng.length - 15] ^= 0xff; // flip byte in IDAT
      for (const badImage of [
        { kind: 'base64', data: Buffer.from('not-a-png-file').toString('base64') },
        { kind: 'base64', data: '!!!invalid-base64!!!' },
        { kind: 'base64', data: pngA.subarray(0, 20).toString('base64') },
        { kind: 'base64', data: badCrcPng.toString('base64') },
        { kind: 'unknown', data: base64A },
      ]) {
        await assert.rejects(
          execDomain(domain, 'parse', {
            backendKey: 'local-windows',
            image: badImage,
            bounds: { x: 0, y: 0, width: 400, height: 300 },
            imageScale: 1,
            knownControls: [],
            words: [],
            mode: 'auto',
          }, ctx1),
          err => err.code === VISION_ERROR_CODES.INVALID_IMAGE,
        );
      }

      // Invalid args & unknown op.
      await assert.rejects(
        execDomain(domain, 'parse', {
          backendKey: '',
          image: { kind: 'base64', data: base64A },
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imageScale: 1,
        }, ctx1),
        err => err.code === VISION_ERROR_CODES.INVALID_ARGS,
      );
      await assert.rejects(
        execDomain(domain, 'nope', {}, ctx1),
        err => err.code === 'WCU_BROKER_OPERATION',
      );

      // FIFO ordering, queue full (maxWaiters=2), AbortSignal cancel of queued job,
      // and independent backendKey isolation.
      const order = [];
      const activeReq = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64A },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
        knownControls: [],
        words: [],
        mode: 'auto',
      }, ctx1).then(r => { order.push('first'); return r; });

      const abortQueued = new AbortController();
      const queued1 = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64B },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
        knownControls: [],
        words: [],
        mode: 'auto',
      }, makeCtx({ connectionId: 'conn-1', signal: abortQueued.signal }));

      const queued2 = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64B },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
        knownControls: [],
        words: [],
        mode: 'auto',
      }, ctx2).then(r => { order.push('third'); return r; });

      await delay(10);
      assert.equal((await execDomain(domain, 'status', { backendKey: 'local-windows' }, ctx1)).queued, 2);

      // 4th request exceeds maxWaiters=2 -> WCU_VISION_QUEUE_FULL.
      await assert.rejects(
        execDomain(domain, 'parse', {
          backendKey: 'local-windows',
          image: { kind: 'base64', data: base64A },
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imageScale: 1,
        }, ctx2),
        err => err.code === VISION_ERROR_CODES.QUEUE_FULL,
      );

      // Meanwhile a distinct backendKey runs immediately on its own parser without blocking.
      const secondaryReq = execDomain(domain, 'parse', {
        backendKey: 'desktop:secondary',
        image: { kind: 'base64', data: base64A },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, ctx2);
      await delay(10);
      assert.equal(spawned.length, 2, 'Distinct backendKey must get its own serial parser');
      spawned[1].calls[0].reply({ controls: [], device: 'cpu' });
      assert.equal((await secondaryReq).device, 'cpu');

      // Cancel queued1 via AbortSignal -> activeReq stays alive, queued2 runs next!
      abortQueued.abort(new Error('client-aborted-queued'));
      await assert.rejects(queued1, /client-aborted-queued/);
      assert.equal((await execDomain(domain, 'status', { backendKey: 'local-windows' }, ctx1)).queued, 1);

      spawned[0].calls[1].reply({ controls: [], device: 'cpu' });
      await activeReq;
      await delay(10);
      assert.equal(spawned[0].calls.length, 3);
      assert.equal(spawned[0].calls[2].req.image, base64B);
      spawned[0].calls[2].reply({ controls: [], device: 'cpu' });
      await queued2;
      assert.deepEqual(order, ['first', 'third']);
      assert.equal(spawned[0].child.exitCode, null, 'Cancelling queued job must not kill active worker');

      // Host imageRef store: stage, cross-scope rejection, consumeOnParse, TTL expiry, closeScope zero-leak.
      const staged = await execDomain(domain, 'image.stage', {
        data: base64A,
        ttlMs: 60_000,
        consumeOnParse: true,
      }, ctx1);
      assert.match(staged.imageRef, /^imgref-/);
      assert.equal(domain.snapshot().retainedResources, 1);
      assert.equal((await readdir(imageStoreDir)).length, 1);

      // Cross-scope access must fail with WCU_BROKER_SCOPE.
      await assert.rejects(
        execDomain(domain, 'parse', {
          backendKey: 'local-windows',
          image: { kind: 'imageRef', ref: staged.imageRef },
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imageScale: 1,
        }, ctx2),
        err => err.code === 'WCU_BROKER_SCOPE',
      );
      await assert.rejects(
        execDomain(domain, 'image.release', { imageRef: staged.imageRef }, ctx2),
        err => err.code === 'WCU_BROKER_SCOPE',
      );

      // Owning scope parses using imageRef -> consumed and file deleted on disk!
      const refParse = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'imageRef', ref: staged.imageRef },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, ctx1);
      await delay(10);
      spawned[0].calls[3].reply({ controls: [{ bbox: [0.1, 0.1, 0.3, 0.3], name: 'FromRef' }], device: 'cpu' });
      const refResult = await refParse;
      assert.equal(refResult.controls[0].name, 'FromRef');
      assert.equal(domain.snapshot().retainedResources, 0);
      await assert.rejects(readdir(imageStoreDir), { code: 'ENOENT' }, 'Empty image store dir must be cleaned up');

      // Reusing consumed imageRef returns stable WCU_VISION_INVALID_IMAGE_REF.
      await assert.rejects(
        execDomain(domain, 'parse', {
          backendKey: 'local-windows',
          image: { kind: 'imageRef', ref: staged.imageRef },
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imageScale: 1,
        }, ctx1),
        err => err.code === VISION_ERROR_CODES.INVALID_IMAGE_REF,
      );

      // TTL expiry cleans up staged temp file automatically.
      const shortStaged = await execDomain(domain, 'image.stage', {
        data: base64B,
        ttlMs: 40,
        consumeOnParse: false,
      }, ctx1);
      assert.equal((await readdir(imageStoreDir)).length, 1);
      await delay(90);
      await assert.rejects(
        execDomain(domain, 'parse', {
          backendKey: 'local-windows',
          image: { kind: 'imageRef', ref: shortStaged.imageRef },
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          imageScale: 1,
        }, ctx1),
        err => err.code === VISION_ERROR_CODES.INVALID_IMAGE_REF,
      );
      await assert.rejects(readdir(imageStoreDir), { code: 'ENOENT' });

      // Deadline expiry on queued/active parse returns WCU_VISION_TIMEOUT.
      const blocker = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64A },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, ctx1);
      const expiring = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64B },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, makeCtx({ connectionId: 'conn-2', deadlineMonoMs: performance.now() + 45 }));
      const keepAlive = setTimeout(() => {}, 2000);
      try {
        await assert.rejects(expiring, err => err.code === VISION_ERROR_CODES.TIMEOUT);
      } finally {
        clearTimeout(keepAlive);
      }

      // closeScope cancels conn-2 staged refs + queued jobs while conn-1 completes.
      const scopedStage = await execDomain(domain, 'image.stage', { data: base64B, ttlMs: 60_000 }, ctx2);
      const conn2Queued = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'imageRef', ref: scopedStage.imageRef },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, ctx2);
      await delay(10);
      await domain.closeScope(ctx2, 'frontend-disconnected');
      await assert.rejects(conn2Queued, err => err.code === 'COMPUTER_USE_CANCELLED');
      await assert.rejects(readdir(imageStoreDir), { code: 'ENOENT' });

      spawned[0].calls[4].reply({ controls: [], device: 'cpu' });
      await blocker;

      // applyConfig hot-update (python/device/maxWaiters) recycles idle worker & bumps parserGeneration;
      // fallbackMode while enabled reports restartRequired.
      const hotApply = await domain.applyConfig({
        config: {
          vision: { enabled: true, fallbackMode: 'auto', python: 'fake-py-2', device: 'cpu' },
          concurrency: { visionMaxWaiters: 4 },
        },
        settings: {},
        env: {},
      });
      assert.deepEqual(hotApply.restartRequired, []);
      assert.equal(spawned[0].child.exitCode, 1, 'Idle worker must be recycled on python/device hot update');

      const afterHot = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64A },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, ctx1);
      await delay(10);
      assert.equal(spawned.length, 3);
      assert.equal(spawned[2].python, 'fake-py-2');
      assert.equal(spawned[2].env.WCU_VISION_DEVICE, 'cpu');
      spawned[2].calls[0].reply({ controls: [], device: 'cpu' });
      const hotResult = await afterHot;
      assert.equal(hotResult.parserGeneration, 2);

      const restartCheck = await domain.applyConfig({
        config: {
          vision: { enabled: true, fallbackMode: 'explicit', python: 'fake-py-2', device: 'cpu' },
          concurrency: { visionMaxWaiters: 4 },
        },
        settings: {},
        env: {},
      });
      assert.deepEqual(restartCheck.restartRequired, ['vision.fallbackMode']);
      assert.equal((await execDomain(domain, 'health', {}, ctx1)).fallbackMode, 'auto');

      // Active-job AbortSignal kills running worker, bumps parserGeneration, and advances queued successor.
      const abortActive = new AbortController();
      const activeToAbort = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64A },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, makeCtx({ connectionId: 'conn-1', signal: abortActive.signal }));
      const successor = execDomain(domain, 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: base64B },
        bounds: { x: 0, y: 0, width: 400, height: 300 },
        imageScale: 1,
      }, ctx2);
      await delay(10);
      abortActive.abort(new Error('client-aborted-active'));
      await assert.rejects(activeToAbort, /client-aborted-active/);
      assert.equal(spawned[2].child.exitCode, 1, 'Aborting active job must terminate stuck worker');
      await delay(10);
      assert.equal(spawned.length, 4, 'Queued successor must respawn clean worker');
      spawned[3].calls[0].reply({ controls: [{ bbox: [0.2, 0.2, 0.4, 0.4], name: 'Recovered' }], device: 'cpu' });
      const succRes = await successor;
      assert.equal(succRes.controls[0].name, 'Recovered');
      assert.equal(succRes.parserGeneration, 3, 'Restarted worker after active abort must advance parserGeneration');

      // Changing vision.enabled requires restart; changing fallbackMode while disabled hot-applies without restart.
      const disableRestart = await domain.applyConfig({
        config: {
          vision: { enabled: false, fallbackMode: 'auto', python: 'fake-py-2', device: 'cpu' },
          concurrency: { visionMaxWaiters: 4 },
        },
        settings: {},
        env: {},
      });
      assert.deepEqual(disableRestart.restartRequired, ['vision.enabled']);

      const disabledDomain = await createDomain({
        config: { vision: { enabled: false, fallbackMode: 'auto' } },
        paths: { controlRoot: path.join(root, 'disabled-ctl') },
      }, { spawnFn: run });
      try {
        const disabledFallbackApply = await disabledDomain.applyConfig({
          config: { vision: { enabled: false, fallbackMode: 'explicit' } },
          settings: {},
          env: {},
        });
        assert.deepEqual(disabledFallbackApply.restartRequired, [], 'fallbackMode change while vision disabled must not require restart');
        assert.equal((await execDomain(disabledDomain, 'health', {}, ctx1)).fallbackMode, 'explicit');
      } finally {
        await disabledDomain.dispose();
      }
    } finally {
      await domain.close();
      await domain.dispose(); // idempotent
    }
    assert.equal(domain.snapshot().retainedResources, 0);
    await assert.rejects(readdir(imageStoreDir), { code: 'ENOENT' });
  }

  // 1c. VisualControls concurrent observe on different regions queues on FIFO parser without generic 'busy'.
  {
    const { run, spawned } = makeFakeSpawn();
    const parser = new LocalVisualParser('fake-py', { run, maxWaiters: 4 });
    const framePng = makeSyntheticPng(80, 60, 20, 50);
    const raw = () => ({
      windowObservation: { hwnd: 123, processId: 45, token: 't1' },
      screenshot: { base64: framePng.toString('base64'), method: 'printwindow', bounds: { x: 0, y: 0, width: 160, height: 120 }, imageScale: 0.5 },
    });
    const visual = new VisualControls(parser, raw, { waitMs: 5000 });
    try {
      const target = { nativeWindowHandle: 123, processId: 45 };
      const pA = visual.observe({}, target, undefined, [0, 0, 0.5, 1], false, false);
      const pB = visual.observe({}, target, undefined, [0.5, 0, 1, 1], false, false);
      await delay(20);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0].calls.length, 1);
      assert.deepEqual(spawned[0].calls[0].req.region, [0, 0, 0.5, 1]);
      spawned[0].calls[0].reply({ controls: [{ bbox: [0.1, 0.1, 0.5, 0.5], name: 'LeftIcon' }], device: 'cpu' });
      const resA = await pA;
      await delay(20);
      assert.equal(spawned[0].calls.length, 2);
      assert.deepEqual(spawned[0].calls[1].req.region, [0.5, 0, 1, 1]);
      spawned[0].calls[1].reply({ controls: [{ bbox: [0.1, 0.1, 0.5, 0.5], name: 'RightIcon' }], device: 'cpu' });
      const resB = await pB;
      assert.equal(resA.status, 'ready');
      assert.equal(resB.status, 'ready');
      assert.equal(resA.controls[0].name, 'LeftIcon');
      assert.equal(resB.controls[0].name, 'RightIcon');
    } finally {
      parser.dispose();
    }
  }

  // Force simultaneous first staging and close before the in-flight write can publish.
  {
    const scope = { principal: 'local-user:a', connectionId: 'c1', browserSession: null };
    const other = { ...scope, browserSession: 'other' };
    for (const limits of [{ maxEntries: 1 }, { maxTotalBytes: Math.max(pngA.length, pngB.length) }]) {
      const store = createHostImageStore({ rootDir: path.join(root, 'racing-store'), ...limits });
      try {
        const results = await Promise.allSettled([store.stage({ bytes: pngA, scope }), store.stage({ bytes: pngB, scope: other })]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(results.find(result => result.status === 'rejected')?.reason.code, VISION_ERROR_CODES.IMAGE_STORE_FULL);
      } finally { await store.close(); }
    }
    for (const scopeOnly of [false, true]) {
      const store = createHostImageStore({ rootDir: path.join(root, 'closing-store') });
      const staged = assert.rejects(store.stage({ bytes: pngA, scope }), { code: VISION_ERROR_CODES.CLOSED });
      await (scopeOnly ? store.closeScope(scope) : store.close());
      await staged;
      assert.equal(store.count(), 0);
      assert.equal(store.stats().totalBytes, 0);
      await store.close();
    }
    if (process.platform === 'win32') {
      const parent = path.join(root, 'wide-parent');
      const dir = path.join(parent, 'vision');
      await mkdir(parent);
      const acl = (filename, script) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, WCU_FIXTURE_ACL_PATH: filename }, encoding: 'utf8', windowsHide: true,
      }).trim();
      acl(parent, `
        $ErrorActionPreference='Stop'
        $acl=[IO.Directory]::GetAccessControl($env:WCU_FIXTURE_ACL_PATH)
        $users=[Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'Read','ContainerInherit,ObjectInherit','None','Allow'))
        [IO.Directory]::SetAccessControl($env:WCU_FIXTURE_ACL_PATH,$acl)
      `);
      const store = createHostImageStore({ rootDir: dir });
      try {
        const staged = await store.stage({ bytes: pngA, scope });
        for (const filename of [dir, path.join(dir, staged.imageRef + '.png')]) {
          assert.equal(acl(filename, `
            $ErrorActionPreference='Stop'
            $acl=if ([IO.Directory]::Exists($env:WCU_FIXTURE_ACL_PATH)) {
              [IO.Directory]::GetAccessControl($env:WCU_FIXTURE_ACL_PATH)
            } else { [IO.File]::GetAccessControl($env:WCU_FIXTURE_ACL_PATH) }
            $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
            $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
            $acl.AreAccessRulesProtected -and ($rules.Count -eq 1) -and $sid.Equals($rules[0].IdentityReference)
          `), 'True', 'Wide parent ACL must not carry into vision staging: ' + filename);
        }
      } finally { await store.close(); }
    }
  }

  // 1d. HostImageStore direct capacity & cleanup check.
  {
    const dir = path.join(root, 'direct-store');
    const store = createHostImageStore({ rootDir: dir, maxEntries: 1 });
    const scope = { principal: 'local-user:a', connectionId: 'c1', browserSession: null };
    try {
      const s1 = await store.stage({ bytes: pngA, scope, ttlMs: 10_000 });
      await assert.rejects(
        store.stage({ bytes: pngB, scope, ttlMs: 10_000 }),
        err => err.code === VISION_ERROR_CODES.IMAGE_STORE_FULL,
      );
      assert.equal(await store.releaseRef(s1.imageRef, scope), true);
      assert.equal(store.count(), 0);
      await assert.rejects(readdir(dir), { code: 'ENOENT' });
    } finally {
      await store.dispose();
    }
  }
}

// ---------------------------------------------------------------------------
// Part 2: Real Broker Multi-Frontend Integration + Direct Mode Isomorphism
// Runs real scripts/visual-controls.py inside real Python with isolated stub
// PYTHONPATH (zero real ML weights, zero real desktop access).
// ---------------------------------------------------------------------------
async function testBrokerIntegration(root) {
  const siteDir = path.join(root, 'py-site');
  const traceFile = path.join(root, 'vision-trace.ndjson');
  const delayFile = path.join(root, 'vision-delay.txt');
  const dataRoot = path.join(root, 'broker-data');
  await mkdir(dataRoot, { recursive: true });
  await createStubPythonSite(siteDir);

  const configFile = path.join(dataRoot, 'config.json');
  await writeFile(configFile, JSON.stringify({
    computerUseEnabled: false,
    browserEnabled: false,
    vision: {
      enabled: true,
      fallbackMode: 'auto',
      python: process.env.PYTHON || 'python',
    },
    concurrency: {
      brokerMode: 'auto',
    },
  }));

  const fixture = randomBytes(16).toString('hex');
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    WCU_DATA_DIR: dataRoot,
    WCU_CONTROL_DIR: path.join(dataRoot, 'control'),
    WCU_TEST_NATIVE_FIXTURE: fixture,
    WCU_CONFIG_FILE: configFile,
    WCU_RUN_LIVE_DESKTOP: '0',
    PYTHONPATH: siteDir,
    WCU_VISION_TRACE_FILE: traceFile,
    WCU_VISION_DELAY_MS_FILE: delayFile,
    WCU_VISION_DEVICE: 'cpu',
  };
  delete env.WCU_VISION_MODELS;
  delete env.WCU_VISION_PYTHON;

  const loaded = loadStartup({ env });
  const paths = { ...resolveDataPaths(env), controlRoot: path.join(dataRoot, 'control') };
  const identity = process.platform === 'win32'
    ? await probeWindowsIdentity({ env })
    : posixIdentity();

  const snapshot = {
    revision: 1,
    workMode: loaded.workMode,
    config: loaded.config,
    settings: loaded.settings,
    env: { ...env, ...loaded.env },
    sourcePath: configFile,
    explicitSharedKeys: ['computerUseEnabled', 'browserEnabled', 'vision.enabled', 'vision.fallbackMode', 'vision.python'],
  };
  const configProvider = { current: () => snapshot, subscribe: () => () => {} };
  const startup = { ...loaded, paths, explicitSharedKeys: snapshot.explicitSharedKeys };

  const png1 = makeSyntheticPng(60, 40, 15, 210);
  const png2 = makeSyntheticPng(60, 40, 45, 175);
  const b64_1 = png1.toString('base64');
  const b64_2 = png2.toString('base64');

  // 2a. Direct mode (`off`) isomorphism check
  {
    const directScope = { principal: `local-user:${identity.identityKey}`, connectionId: 'direct-1', browserSession: null };
    const direct = await createDirectAdapter({
      startup,
      identity,
      configProvider,
      transportInfo: { transport: 'stdio-legacy', ...directScope },
    });
    try {
      const info = await direct.attach();
      assert.equal(info.brokerPid, null);
      const { snapshot: stopSnap } = await direct.subscribeStop(() => {});
      let cfgRev = info.configRevision;
      await direct.subscribeConfig(st => { cfgRev = st.revision; });
      const reqCtx = () => ({
        ...directScope,
        requestId: 'd-' + Math.random().toString(16).slice(2),
        turnId: 'turn-d',
        trustedTurn: true,
        configRevision: cfgRev,
        stopGeneration: stopSnap.stopGeneration,
        deadlineMs: Date.now() + 25_000,
        deadlineMonoMs: performance.now() + 25_000,
      });
      const res = await direct.request('vision', 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: b64_1 },
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        imageScale: 1,
        knownControls: [],
        words: [],
        mode: 'auto',
      }, reqCtx());
      assert.equal(res.device, 'cpu');
      assert.equal(res.parserGeneration, 1);
      assert.ok(Array.isArray(res.controls) && res.controls.length >= 1);
      assert.equal(res.controls[0].name, 'Search');

      // Test createBrokerVisionParser adapter with imageRef on direct adapter
      const brokerParser = createBrokerVisionParser({
        adapter: direct,
        backendKey: 'local-windows',
        useImageRef: true,
        getContext: () => reqCtx(),
      });
      const parsedViaAdapter = await brokerParser.parse(png2, [0.1, 0.1, 0.9, 0.9], [], [], {
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        imageScale: 1,
        mode: 'explicit',
      });
      assert.equal(parsedViaAdapter.device, 'cpu');
      assert.equal(parsedViaAdapter.parserGeneration, 1);
    } finally {
      await direct.close();
    }
  }

  // Clear trace file before real multi-frontend Broker test.
  await writeFile(traceFile, '');

  // 2b. Real multi-frontend Broker test: same brokerPid, single shared parser,
  // desktop lock decoupling, host imageRef, and disconnect cleanup.
  const scopeA = { principal: `local-user:${identity.identityKey}`, connectionId: 'fe-a-1', browserSession: null };
  const scopeB = { principal: `local-user:${identity.identityKey}`, connectionId: 'fe-b-1', browserSession: null };
  const feA = createBrokerAdapter({
    startup,
    identity,
    env,
    configProvider,
    transportInfo: { transport: 'stdio-legacy', ...scopeA },
  });
  const feB = createBrokerAdapter({
    startup,
    identity,
    env,
    configProvider,
    transportInfo: { transport: 'stdio-legacy', ...scopeB },
  });
  const mgmt = createBrokerAdapter({
    startup,
    identity,
    env,
    configProvider,
    role: 'local-management',
    transportInfo: { transport: 'local-control', principal: `local-user:${identity.identityKey}`, connectionId: 'mgmt-1', browserSession: null },
  });

  let stage = 'attach';
  try {
    const [infoA, infoB] = await Promise.all([feA.attach(), feB.attach()]);
    stage = 'attached';
    assert.ok(Number.isSafeInteger(infoA.brokerPid) && infoA.brokerPid > 0, 'Must attach to real Broker PID');
    assert.equal(infoB.brokerPid, infoA.brokerPid, 'Both frontends must converge on the same brokerPid');
    assert.equal(infoB.brokerGeneration, infoA.brokerGeneration, 'Same brokerGeneration');

    stage = 'subscribe';
    const { snapshot: stopA } = await feA.subscribeStop(() => {});
    const { snapshot: stopB } = await feB.subscribeStop(() => {});
    let revA = infoA.configRevision;
    let revB = infoB.configRevision;
    await feA.subscribeConfig(st => { revA = st.revision; });
    await feB.subscribeConfig(st => { revB = st.revision; });

    const ctxFor = (scope, rev, stopGen, extra = {}) => ({
      ...scope,
      requestId: 'r-' + Math.random().toString(16).slice(2),
      turnId: 't-' + scope.connectionId,
      trustedTurn: true,
      configRevision: rev,
      stopGeneration: stopGen,
      deadlineMs: Date.now() + 25_000,
      deadlineMonoMs: performance.now() + 25_000,
      ...extra,
    });

    stage = 'concurrent-parse';
    // Two frontends concurrently parse on the same backendKey -> shared single Python parser!
    const [rA, rB] = await Promise.all([
      feA.request('vision', 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: b64_1 },
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        imageScale: 1,
        region: [0, 0, 1, 1],
        knownControls: [],
        words: [],
        mode: 'auto',
      }, ctxFor(scopeA, revA, stopA.stopGeneration)),
      feB.request('vision', 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'base64', data: b64_2 },
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        imageScale: 1,
        knownControls: [],
        words: [{ text: 'Go', box: [0.05, 0.05, 0.2, 0.2] }],
        mode: 'explicit',
      }, ctxFor(scopeB, revB, stopB.stopGeneration)),
    ]);
    assert.equal(rA.device, 'cpu');
    assert.equal(rB.device, 'cpu');
    assert.equal(rA.parserGeneration, 1);
    assert.equal(rB.parserGeneration, 1);

    stage = 'trace-check';
    const traceLines = (await readFile(traceFile, 'utf8')).trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    const spawns = traceLines.filter(e => e.event === 'spawn');
    const detects = traceLines.filter(e => e.event === 'detect');
    assert.equal(spawns.length, 1, 'Multi-frontend calls for same backendKey must share 1 parser spawn');
    assert.equal(detects.length, 2, 'Both frontend requests must execute through that shared parser');
    assert.equal(detects[0].pid, spawns[0].pid);
    assert.equal(detects[1].pid, spawns[0].pid);

    stage = 'status-health';
    const status = await feA.request('vision', 'status', { backendKey: 'local-windows' }, ctxFor(scopeA, revA, stopA.stopGeneration));
    assert.deepEqual(status, { running: true, queued: 0, parserGeneration: 1 });
    const health = await feA.request('vision', 'health', {}, ctxFor(scopeA, revA, stopA.stopGeneration));
    assert.equal(health.enabled, true);
    assert.equal(health.backends['local-windows'].running, true);

    stage = 'desktop-lease';
    // Pure pixel computation decoupled from desktop lock:
    // Hold desktop lease on feA while feB runs vision:parse using staged host imageRef!
    const lease = await feA.request('desktop', 'lease.acquire', { target: 'current', mode: 'write', wait: true }, ctxFor(scopeA, revA, stopA.stopGeneration));
    assert.ok(lease?.ticket, 'Desktop lease acquired by feA');
    try {
      const leaseStatus = await feB.request('desktop', 'lease.status', {}, ctxFor(scopeB, revB, stopB.stopGeneration));
      assert.equal(leaseStatus.busy, true, 'Desktop lease must be actively held while vision runs');
      stage = 'image-stage-under-lease';
      const staged = await feB.request('vision', 'image.stage', {
        data: b64_1,
        ttlMs: 60_000,
        consumeOnParse: true,
      }, ctxFor(scopeB, revB, stopB.stopGeneration));
      stage = 'parse-under-lease';
      const parsedWhileLocked = await feB.request('vision', 'parse', {
        backendKey: 'local-windows',
        image: { kind: 'imageRef', ref: staged.imageRef },
        bounds: { x: 0, y: 0, width: 600, height: 400 },
        imageScale: 1,
        knownControls: [],
        words: [],
        mode: 'auto',
      }, ctxFor(scopeB, revB, stopB.stopGeneration));
      assert.equal(parsedWhileLocked.device, 'cpu');
      assert.equal(parsedWhileLocked.parserGeneration, 1);
    } finally {
      await feA.request('desktop', 'lease.release', { ticket: lease.ticket }, ctxFor(scopeA, revA, stopA.stopGeneration));
    }

    stage = 'disconnect-cleanup';
    // Disconnect cleanup test: feB stages a non-consumed imageRef and queues behind a slow feA job,
    // then feB disconnects; Broker must reclaim feB's queued item and delete its imageRef temp file!
    await writeFile(delayFile, '350');
    const stagedBeforeDisconnect = await feB.request('vision', 'image.stage', {
      data: b64_2,
      ttlMs: 60_000,
      consumeOnParse: false,
    }, ctxFor(scopeB, revB, stopB.stopGeneration));
    assert.ok(stagedBeforeDisconnect.imageRef);

    const slowA = feA.request('vision', 'parse', {
      backendKey: 'local-windows',
      image: { kind: 'base64', data: b64_1 },
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      imageScale: 1,
    }, ctxFor(scopeA, revA, stopA.stopGeneration));
    await delay(50);
    const queuedB = feB.request('vision', 'parse', {
      backendKey: 'local-windows',
      image: { kind: 'imageRef', ref: stagedBeforeDisconnect.imageRef },
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      imageScale: 1,
    }, ctxFor(scopeB, revB, stopB.stopGeneration));
    queuedB.catch(() => {});
    await delay(50);

    // Disconnect feB abruptly!
    await feB.close();
    await slowA;
    await writeFile(delayFile, '0');
    // Allow broker disconnect handler a short tick to run closeScope.
    await delay(100);

    const healthAfterDisconnect = await feA.request('vision', 'health', {}, ctxFor(scopeA, revA, stopA.stopGeneration));
    assert.equal(healthAfterDisconnect.queued, 0, 'Disconnected frontend queued request must be cleaned');
    assert.equal(healthAfterDisconnect.imageStore.count, 0, 'Disconnected frontend staged imageRef must be cleaned');
    assert.equal(healthAfterDisconnect.retainedResources, 0, 'No retained resources after disconnect cleanup');

    const visionImagesParent = path.join(paths.controlRoot, 'vision-images');
    const leftoverFiles = await listFilesRecursive(visionImagesParent);
    assert.deepEqual(leftoverFiles, [], 'Zero temp PNG files may remain after disconnect');
  } catch (err) {
    err.message = `[stage=${stage}] ${err.message}`;
    throw err;
  } finally {
    await feA.close().catch(() => {});
    await feB.close().catch(() => {});
    try {
      await mgmt.attach();
      await mgmt.shutdown();
    } catch {}
    await mgmt.close().catch(() => {});
  }

  // After shutdown, zero image files remain under controlRoot/vision-images.
  const remainingAfterShutdown = await listFilesRecursive(path.join(paths.controlRoot, 'vision-images'));
  assert.deepEqual(remainingAfterShutdown, [], 'Zero temp files remain after Broker shutdown');
}

async function listFilesRecursive(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await listFilesRecursive(full));
    else files.push(full);
  }
  return files;
}

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-vision-broker-'));
try {
  await testDomainUnit(root);
  await testBrokerIntegration(root);
  console.log(JSON.stringify({
    passed: true,
    suite: 'm2-vision-broker-domain',
    unitDomain: true,
    multiFrontendSameBrokerPid: true,
    singleParserFifoPerBackend: true,
    desktopLockDecoupled: true,
    imageRefZeroLeak: true,
    directModeIsomorphic: true,
  }));
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {});
}
