// A browser for the local UI tests, independent of the agent's Browser Lane.
// Uses a fresh directory and inherited pipe, with no remote debugging listener.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { BrowserPipe } from '../../mcp/browser-pipe.mjs';
import { browserChildEnv } from '../../mcp/policy.mjs';

export async function temporaryChrome(root) {
  const program = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
    .flatMap(file => ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].map(key => process.env[key] && path.join(process.env[key], file)))
    .find(file => file && existsSync(file));
  assert.ok(program, 'Chrome or Edge is required for UI tests');
  const child = spawn(program, ['--headless=new', '--no-first-run', '--disable-sync', '--disable-background-networking',
    '--disable-default-apps', '--disable-extensions', '--remote-debugging-pipe', '--user-data-dir=' + root, 'about:blank'],
  { windowsHide: true, env: browserChildEnv(), stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const pipe = new BrowserPipe(child), requests = new Map(), errors = [];
  let sequence = 0;
  pipe.onmessage = raw => {
    const msg = JSON.parse(raw);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description ?? 'Uncaught UI error');
    const entry = requests.get(msg.id);
    if (!entry) return;
    requests.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
  };
  pipe.onclose = () => {
    for (const { timer, reject } of requests.values()) { clearTimeout(timer); reject(Error('Test browser closed')); }
    requests.clear();
  };
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { requests.delete(id); reject(Error('UI browser timed out: ' + method)); }, 15000);
      requests.set(id, { resolve, reject, timer });
      pipe.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async function page(url) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const cdp = (method, params) => send(method, params, sessionId);
    await cdp('Runtime.enable');
    await cdp('Page.enable');
    await cdp('Page.navigate', { url });
    async function evaluate(expression) {
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    }
    async function until(expression) {
      const deadline = Date.now() + 15000;
      do {
        assert.deepEqual(errors, []);
        try { if (await evaluate(expression)) return; }
        catch (error) { if (!/context.*(destroyed|found)|Cannot find context/i.test(error.message)) throw error; }
        await delay(30);
      } while (Date.now() < deadline);
      throw Error('UI timeout: ' + expression + ' | ' + (await evaluate("document.body.innerText.slice(-360)")));
    }
    const query = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
    const wait = selector => until('Boolean(' + query(selector) + ')');
    const click = async selector => {
      await until(query(selector) + '?.disabled === false');
      await evaluate(query(selector) + '.click()');
    };
    const fill = async (selector, value) => {
      await wait(selector);
      await evaluate('(() => { const el = ' + query(selector) + '; el.value = ' + JSON.stringify(value) +
        '; for (const type of ["input","change"]) el.dispatchEvent(new Event(type, {bubbles:true})); })()');
    };
    return { evaluate, until, wait, click, fill, cdp, query,
      async screenshot(dest) { await writeFile(dest, Buffer.from((await cdp('Page.captureScreenshot')).data, 'base64')); },
      async close() { await send('Target.closeTarget', { targetId }); } };
  }
  return { page, errors, async close() {
    if (!pipe.closed) await send('Browser.close').catch(() => {});
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([exited, delay(3000, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
    }
    pipe.close();
  } };
}
