// One private Chromium instance per illustration set, including layout checks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BrowserPipe } from '../mcp/browser-pipe.mjs';

const browser = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/microsoft-edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(file => file && existsSync(file));
assert.ok(browser, 'Set CHROME_PATH to the local Chrome or Edge executable');

function startBrowser(root) {
  // Use Chromium's inherited pipe, never a debugging port or an existing browser.
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(SystemRoot|WINDIR|PATH|ProgramFiles( \(x86\))?|LANG|SystemDrive)$/i.test(key)));
  const child = spawn(browser, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
    '--edge-skip-compat-layer-relaunch', '--disable-background-networking', '--disable-sync',
    '--disable-extensions', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--disable-search-engine-choice-screen', '--mute-audio', '--window-size=1180,800',
    '--force-color-profile=srgb', '--remote-debugging-pipe', '--user-data-dir=' + path.join(root, 'browser'),
    'about:blank',
  ], {
    env: { ...env, TEMP: root, TMP: root, TMPDIR: root, HOME: root },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  const pipe = new BrowserPipe(child);
  let id = 0;
  const pending = new Map();
  pipe.onmessage = text => {
    const reply = JSON.parse(text);
    const call = pending.get(reply.id ?? (reply.sessionId + ':' + reply.method));
    if (call) reply.error ? call.reject(new Error(reply.error.message)) : call.resolve(reply.result);
  };
  pipe.onclose = () => {
    for (const call of pending.values()) call.reject(new Error('The headless browser disconnected'));
  };
  function waitFor(requestId, method, payload) {
    const result = Promise.withResolvers();
    const timeout = setTimeout(() => result.reject(new Error('Timed out in ' + method)), 15000);
    pending.set(requestId, result);
    try { if (payload) pipe.send(JSON.stringify(payload)); }
    catch (error) { result.reject(error); }
    return result.promise.finally(() => {
      clearTimeout(timeout);
      pending.delete(requestId);
    });
  }
  function send(method, params = {}, sessionId) {
    const requestId = ++id;
    return waitFor(requestId, method, { id: requestId, method, params, sessionId });
  }
  return {
    send,
    once: (sessionId, method) => waitFor(sessionId + ':' + method, method),
    async close() {
      const stop = setTimeout(() => child.kill(), 3000);
      try {
        await send('Browser.close').catch(() => {});
        await exited;
      } finally {
        clearTimeout(stop);
        pipe.close();
      }
    },
  };
}

export async function withChromium(task) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-asset-render-'));
  try {
    const headless = startBrowser(root);
    try {
      return await task(headless, root);
    } finally {
      await headless.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

// Measure and capture the same document. No pre-existing screenshot is
// replaced until all requested pages have passed their layout checks.
export async function renderLocalFigures(base, jobs) {
  const images = new Map();
  await withChromium(async ({ send, once }) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    await page('Page.enable');
    await page('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    for (const { url, name, scale = 1, width: viewportWidth, height: viewportHeight } of jobs) {
      await page('Emulation.setDeviceMetricsOverride', {
        width: viewportWidth ?? 1024, height: viewportHeight ?? 1024, deviceScaleFactor: scale, mobile: false,
      });
      const [, navigation] = await Promise.all([
        once(sessionId, 'Page.loadEventFired'),
        page('Page.navigate', { url }),
      ]);
      assert.ok(!navigation.errorText, name + ': ' + navigation.errorText);
      const report = await page('Runtime.evaluate', {
        expression: 'window.figureReady', awaitPromise: true, returnByValue: true,
      });
      const { width, height, problems } = report.result.value ?? {};
      assert.ok(width && height && Array.isArray(problems), name + ': ' + (report.result.description ?? 'layout failed'));
      assert.deepEqual(problems, [], name + ': ' + problems.join(', '));
      if (viewportWidth) assert.deepEqual([width, height], [viewportWidth, viewportHeight]);
      const { data } = await page('Page.captureScreenshot', {
        format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 },
      });
      const png = Buffer.from(data, 'base64');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width * scale, height * scale]);
      images.set(name, png);
    }
  });
  for (const [name, png] of images) {
    await writeFile(new URL(name, base), png);
    console.log(name, png.readUInt32BE(16) + 'x' + png.readUInt32BE(20));
  }
}
