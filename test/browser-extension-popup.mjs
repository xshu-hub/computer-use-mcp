// Exercise the shipped popup with a deterministic local worker fixture. Only
// the extension APIs are simulated. No personal profile, permissions or host.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { temporaryChrome } from './m4/temporary-chrome.mjs';

const dir = fileURLToPath(new URL('../extension/', import.meta.url));
const screenshots = process.argv.find(arg => arg.startsWith('--screenshots='))?.slice('--screenshots='.length);
const json = async name => JSON.parse(await readFile(path.join(dir, name), 'utf8'));
const manifest = await json('manifest.json');
const popup = pathToFileURL(path.resolve(dir, 'popup.html')).href;

function fixture(url, manifest, locale, strings, update) {
  if (location.href !== url) return;
  const listeners = [];
  const state = { state: 'connected', allowed: true, version: manifest.version, tabs: [],
    scope: { mode: 'tab', revision: 1 }, recording: null, tabPolicy: 2, tableRead: 1, tableRowParts: 1,
    stableTaskGroups: 1, visualFeedback: 1, localFeedback: update ? undefined : 1 };
  window.mock = { state, actions: [], notify: (type = 'changed') => listeners.forEach(fn => fn({ type })) };
  Object.assign(window.chrome, {
    i18n: { getUILanguage: () => locale.replace('_', '-'), getMessage(key, args) {
      return strings[key]?.message.replace(/\$\w+\$/g, () => args[0]) || '';
    } },
    extension: { getViews: () => [window] },
    management: { getSelf: async () => ({ id: 'fixture', installType: 'development', version: manifest.version }) },
    windows: { getCurrent: async () => ({ type: 'normal', id: 42 }) },
    permissions: { contains: async () => false }, storage: { local: { get: async () => ({}) } },
    runtime: { id: 'fixture', getManifest: () => manifest, getURL: () => 'data:application/json,' + encodeURIComponent(JSON.stringify(manifest)),
      onMessage: { addListener: fn => listeners.push(fn) }, async sendMessage(message) {
        switch (message.type) {
          case 'status': return structuredClone(state);
          case 'library-pending': return { pending: !!mock.pending };
          case 'tab-access-status': return mock.tab || { pending: false };
          case 'record-access-status': return mock.record || { pending: false };
          default: mock.actions.push(message); return null;
        }
      } },
  });
}

async function exercise(browser, locale, theme, update = false) {
  const strings = await json(`_locales/${locale}/messages.json`);
  const page = await browser.page('about:blank');
  const { evaluate, cdp, until } = page;
  const params = [popup, manifest, locale, strings, update];
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${fixture})(...${JSON.stringify(params)})` });
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
  await cdp('Page.navigate', { url: popup });
  await until(`document.readyState === 'complete' && document.getElementById('state')?.textContent`);
  const layout = async name => {
    const size = await evaluate(`(async () => {
      await document.fonts.ready;
      const { width, height } = document.body.getBoundingClientRect();
      return { width, height: Math.ceil(height), fits: document.body.scrollWidth <= document.body.clientWidth,
        header: document.querySelector('header').offsetHeight,
        top: document.querySelector('#allow').getBoundingClientRect().top };
    })()`);
    assert.ok(size.fits, `${name} should not overflow horizontally`);
    if (screenshots) {
      const clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 2 };
      const { data } = await cdp('Page.captureScreenshot', { clip, captureBeyondViewport: true });
      await writeFile(path.join(screenshots, `${locale}-${theme}-${name}.png`), Buffer.from(data, 'base64'));
    }
    return size;
  };
  if (update) {
    await until(`!document.getElementById('extension-update').hidden`);
    await layout('update');
    await evaluate(`Object.assign(mock.state, {state:'working', tabs:[1]}); mock.notify()`);
    await until(`document.getElementById('update-state').textContent`);
    assert.ok(await evaluate(`document.getElementById('apply-extension-update').disabled`));
    await layout('busy-update');
    assert.deepEqual(await evaluate('mock.actions'), []);
    return page.close();
  }
  const idle = await layout('connected');
  await evaluate(`Object.assign(mock.state, {state:'working', tabs:[1,2]}); mock.notify()`);
  await until(`!document.getElementById('stop').hidden`);
  const working = await layout('working');
  await evaluate(`mock.state.settling=true; mock.notify()`);
  await until(`document.getElementById('state').textContent === ${JSON.stringify(strings.state_settling.message)}`);
  assert.equal(await evaluate(`document.getElementById('stop').hidden`), false);
  const settling = await layout('settling');
  assert.equal(working.top, idle.top);
  assert.deepEqual(settling, working);
  await evaluate(`mock.state.settling=false; mock.tab={pending:true,requestId:'tab',origin:'https://orders.example.org'}; mock.notify()`);
  await until(`!document.getElementById('tab-access').hidden`);
  await layout('request');
  await evaluate(`mock.tab.origin='https://'+'x'.repeat(63)+'.'+'y'.repeat(63)+'.example.org'; mock.notify()`);
  await until(`document.getElementById('tab-origin').textContent.length > 125`);
  await layout('long');
  await evaluate(`mock.tab=null; mock.record={pending:true,requestId:'rec',origin:'https://orders.example.org'}; mock.notify()`);
  await until(`!document.getElementById('record-access').hidden`);
  await layout('record-request');
  await evaluate(`mock.record=null; mock.state.recording={origin:'https://orders.example.org'}; mock.notify()`);
  await until(`!document.getElementById('stop-record').hidden && document.getElementById('stop').hidden`);
  assert.equal((await layout('recording')).header, idle.header, 'Recording keeps the same header size');
  await evaluate(`mock.state.recording.blockedCount=1; mock.notify()`);
  await until(`document.getElementById('hint').textContent === ${JSON.stringify(strings.popup_recording_blocked.message)}`);
  await layout('blocked');
  for (const state of ['paused', 'off', 'waiting']) {
    await evaluate(`Object.assign(mock.state, {state:'${state}', allowed:${state !== 'paused'}, recording:null, tabs:[]}); mock.notify()`);
    await until(`document.getElementById('state').textContent === ${JSON.stringify(strings['state_' + state].message)}`);
    assert.ok(await evaluate(`document.getElementById('stop').hidden && document.getElementById('scope-session').disabled`));
    await layout(state);
  }
  await evaluate(`Object.assign(mock.state, {state:'connected', recording:null}); mock.notify()`);
  await page.fill('#scope', 'always');
  await until(`!document.getElementById('scope-actions').hidden`);
  await layout('scope');
  await page.click('#scope-cancel');
  assert.equal(await evaluate(`document.getElementById('scope').value`), 'tab');
  await evaluate(`mock.pending=true; mock.notify('library-state-changed'); document.querySelector('summary').click()`);
  await until(`document.getElementById('library-label').textContent === ${JSON.stringify(strings.library_pending.message)}`);
  assert.ok(await evaluate(`document.querySelector('#library svg') && document.querySelector('details').open`));
  await layout('shortcuts');
  assert.deepEqual(await evaluate('mock.actions'), []);
  await evaluate(`Object.assign(mock.state, {state:'working', tabs:[1], settling:true}); mock.notify()`);
  await until(`!document.getElementById('stop').hidden`);
  await evaluate(`document.getElementById('stop').focus()`);
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', {
    type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : '',
  });
  assert.deepEqual(await evaluate('mock.actions'), [{ type:'stop' }]);
  await page.close();
}

if (screenshots) await mkdir(screenshots, { recursive: true });
const root = await mkdtemp(path.join(os.tmpdir(), 'cu-popup-test-'));
let browser;
try {
  browser = await temporaryChrome(root);
  for (const locale of ['zh_CN', 'en']) for (const theme of ['light', 'dark']) {
    await exercise(browser, locale, theme);
    await exercise(browser, locale, theme, true);
  }
  assert.deepEqual(browser.errors, []);
  console.log('PASS popup light/dark, zh_CN/en', screenshots || '');
} finally {
  await browser?.close();
  await rm(root, { force: true, recursive: true, maxRetries: 4 });
}
