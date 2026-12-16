import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { realpathSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { LocalVisualParser, visionModels, visionPaths, visionPython } from '../../../mcp/visual-controls.mjs';
import { withStandaloneSession } from '../../e2e/helpers.mjs';

const root = mkdtempSync(path.join(realpathSync.native(os.tmpdir()), 'wcu-vision-'));
const requests = [];
let parser;
try {
  const data = path.join(root, 'data 模型');
  const alternate = path.join(root, 'alternate', 'models');
  const env = { ...process.env, WCU_DATA_DIR: data, LOCALAPPDATA: root };
  delete env.WCU_VISION_MODELS;
  delete env.WCU_VISION_PYTHON;
  const models = path.join(data, 'vision');
  assert.equal(visionPaths(env).models, models);
  mkdirSync(alternate, { recursive: true });
  writeFileSync(path.join(alternate, 'detector.pt'), 'fixture');
  assert.equal(visionModels(env), undefined, 'only the project model folder is searched implicitly');
  assert.equal(visionModels(env, alternate), alternate);
  mkdirSync(models, { recursive: true });
  writeFileSync(path.join(models, 'detector.pt'), 'fixture');
  assert.equal(visionModels(env), models);
  assert.equal(visionModels(env, alternate), alternate, 'configured models override the project folder');
  assert.equal(visionModels({ ...env, WCU_VISION_MODELS: root }), root);
  assert.equal(visionPython('config-python', { ...env, WCU_VISION_PYTHON: 'env-python' }), 'env-python');

  parser = new LocalVisualParser('fixture', { env, maxWaiters: 2, run() {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on('data', bytes => requests.push({ request: JSON.parse(bytes), reply: text => child.stdout.write(text) }));
    child.kill = () => child.emit('close');
    return child;
  } });
  const parse = (n, signal) => parser.parse(Buffer.from([n]), null, [], [], { signal });
  const a = parse(1);
  const controller = new AbortController();
  const b = parse(2, controller.signal);
  const c = parse(3);
  await assert.rejects(parse(4), /WCU_VISION_QUEUE_FULL/);
  assert.equal(requests.length, 1);
  const reason = new Error('fixture cancellation');
  controller.abort(reason);
  await assert.rejects(b, error => error === reason);
  requests[0].reply('{"controls":[]}\n');
  await a;
  assert.equal(requests[1].request.image, 'Aw==');
  requests[1].reply('{"controls":[]}\n');
  await c;
  assert.equal(parser.status().queued, 0);
  const activeController = new AbortController();
  const active = parse(5, activeController.signal);
  const successor = parse(6);
  activeController.abort(reason);
  await assert.rejects(active, error => error === reason);
  assert.equal(parser.status().parserGeneration, 2);
  assert.equal(requests[3].request.image, 'Bg==');
  requests[3].reply('{"controls":[]}\n');
  await successor;
  const configFile = path.join(root, 'config.json');
  writeFileSync(configFile, JSON.stringify({ vision: { enabled: false } }));
  await withStandaloneSession({ env: { WCU_TEST_LEGACY_BACKEND: '1', WCU_CONFIG_FILE: configFile,
    WCU_VISION_MODELS: models, WCU_VISION_PYTHON: 'fixture-does-not-exist.exe' } }, async ({ client, control }) => {
    const hasVision = async () => (await client.request('tools/list')).tools
      .some(tool => Object.hasOwn(tool.inputSchema.properties, 'vision'));
    assert.equal(await hasVision(), false, 'Explicit config false must override the offline visual fallback');
    writeFileSync(configFile, JSON.stringify({ vision: { enabled: true, fallbackMode: 'explicit' } }));
    const applied = await control('config.reload');
    assert.equal(applied.ok, true);
    assert.deepEqual([...applied.restartRequired].sort(), ['vision.enabled']);
    assert.equal(applied.config.vision.enabled, false);
    assert.equal(await hasVision(), false);
  });
  console.log('PASS W0 visual path precedence, bounded FIFO and queued cancellation');
} finally {
  parser?.close();
  rmSync(root, { recursive: true, force: true });
}
