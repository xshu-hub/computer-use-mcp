// node assets/ui/render.mjs   (Node 22+, local Chrome or Edge, optional CHROME_PATH)
// Render the packaged management UI. The only backend operation is a read of
// the built-in settings. No installed configuration or live desktop is used.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { withChromium } from '../chromium.mjs';
import { buildUiSchemaDescriptor, createLocalUiServer, loadUiStrings } from '../../mcp/management-ui.mjs';
import { indicatorText } from '../../mcp/overlay-strings.mjs';
import { DEFAULT_CONFIG } from '../../mcp/settings-schema.mjs';
import { getConfigByPath, normalizeConfig } from '../../mcp/settings.mjs';

const basicHeadings = { general: 'basicGeneral', browser: 'basicBrowser', tools: 'basicTools', failsafe: 'basicSafety' };
const basicPages = Object.keys(basicHeadings);
const pages = [...basicPages, 'concurrency', 'overlay'];
const width = 1180;
const scale = 2;
// Use the page's own navigation and section selector. Do not rewrite the DOM,
// stylesheet or settings to prepare a screenshot.
async function openSection(name, basic) {
  const tab = basic ? name : 'advanced';
  const button = [...document.querySelectorAll('#wizard-nav cu-button')].find(b => b.dataset.tab === tab);
  if (!button) throw new Error('Missing settings tab ' + tab);
  if (!button.classList.contains('active')) button.click();
  await new Promise(requestAnimationFrame);
  if (!basic) {
    const picker = document.getElementById('advanced-section');
    if (!picker || ![...picker.options].some(option => option.value === name)) {
      throw new Error('Missing advanced section ' + name);
    }
    if (picker.value !== name) {
      picker.value = name;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  const panel = document.querySelector('.learning-panel');
  if (panel) {
    const deadline = performance.now() + 5000;
    while (!panel.querySelector('.stat-bar').childElementCount) {
      if (performance.now() > deadline) throw Error('Missing learning status');
      await new Promise(requestAnimationFrame);
    }
  }
  await document.fonts.ready;
  await new Promise(requestAnimationFrame);
  const bounds = [...document.querySelectorAll('#wizard-nav, #wizard-main')].map(el => el.getBoundingClientRect());
  return Math.max(600, Math.ceil(Math.max(...bounds.map(r => r.bottom))) + 24);
}

async function inspectSection() {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const visible = el => !!el && el.getClientRects().length > 0;
  const boxes = document.querySelectorAll('header, #wizard-nav, #wizard-main .card, #advanced-section, .field-row, .preview-box');
  const tools = document.querySelector('.tool-list cu-editor');
  const picker = document.getElementById('advanced-section');
  const main = document.getElementById('wizard-main');
  const controls = [...document.querySelectorAll('cu-button,cu-switch,cu-editor,cu-picker')].filter(visible);
  const fields = [...main.querySelectorAll('.field-row')].filter(visible).map(row => {
    const control = row.querySelector('cu-switch,cu-editor,cu-picker');
    return [
      row.dataset.path, row.querySelector('strong').textContent.trim(),
      control.matches('cu-switch') ? control.checked : control.value,
    ];
  });
  const panelText = main.innerText;
  return {
    language: document.documentElement.lang,
    title: document.querySelector('#ui-title').textContent,
    tabs: [...document.querySelectorAll('#wizard-nav cu-button')].filter(visible).map(b => b.dataset.tab),
    active: document.querySelector('#wizard-nav cu-button.active')?.dataset.tab,
    section: picker && visible(picker) ? picker.value : null,
    options: picker ? [...picker.options].map(option => option.value) : [],
    heading: main.querySelector('h2')?.textContent.trim(),
    resetVisible: visible(document.getElementById('btn-reset-all')),
    hasVisiblePaths: [...main.querySelectorAll('.field-key')].some(visible) || fields.some(([key]) => panelText.includes(key)),
    clipped: document.documentElement.scrollWidth > innerWidth || [...boxes].filter(visible).some(el => {
      const r = el.getBoundingClientRect();
      return !r.width || !r.height || r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight;
    }),
    clippedText: controls.filter(el => el.matches('cu-editor') && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.id),
    blocked: controls.filter(el => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return !el.contains(hit);
    }).map(el => el.dataset.tab || el.closest('.field-row')?.dataset.path || el.id),
    failed: !!document.querySelector('.status-bar.err, .field-err:not(:empty)'),
    preview: document.querySelector('.preview-box')?.textContent,
    toolsVisible: !!tools && tools.scrollWidth <= tools.clientWidth && tools.scrollHeight <= tools.clientHeight,
    fields,
  };
}

async function visitPage({ send, once }, root, locale, managementService, visit) {
  const schema = buildUiSchemaDescriptor(locale);
  const ui = await createLocalUiServer({
    locale, managementService, env: { WCU_DATA_DIR: path.join(root, 'data'), WCU_UPDATE_OFFLINE: '1' },
  });
  try {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params) => send(method, params, sessionId);
    let viewportWidth = width;
    const resize = height => page('Emulation.setDeviceMetricsOverride', {
      width: viewportWidth, height, deviceScaleFactor: scale, mobile: false,
    });
    async function evaluate(expression) {
      const reply = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? 'Page evaluation failed');
      return reply.result.value;
    }
    await resize(800);
    const navigation = await page('Page.navigate', { url: ui.launchUrl });
    assert.ok(!navigation.errorText, 'Local UI failed to open');
    async function waitFor(selector) {
      const deadline = Date.now() + 10000;
      while (!await evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) {
        assert.ok(Date.now() < deadline, 'Management UI timed out waiting for ' + selector);
        await delay(25);
      }
    }
    await waitFor('#wizard-nav cu-button.active');
    const inspect = () => evaluate('(' + inspectSection + ')()');
    async function open(name, { basic = false, pageWidth = width } = {}) {
      if (viewportWidth !== pageWidth) {
        viewportWidth = pageWidth;
        await resize(800);
      }
      const section = schema.advanced.find(s => s.id === name);
      const height = await evaluate('(' + openSection + ')(' + JSON.stringify(name) + ',' + basic + ')');
      await resize(height);
      const actual = await inspect();
      assert.equal(actual.active, basic ? name : 'advanced');
      assert.equal(actual.section, basic ? null : name);
      return { section, height, actual };
    }
    await visit({ open, inspect, schema, evaluate, page, waitFor, nextEvent: method => once(sessionId, method) });
    await send('Target.closeTarget', { targetId });
  } finally {
    await ui.close();
  }
}

// Reuse the same isolated page and transport in test/ui-copy.mjs --browser.
export async function withSettingsBrowser(task) {
  return withChromium((headless, root) => task((locale, service, visit) => visitPage(headless, root, locale, service, visit), root));
}

async function renderLocale(visit, locale, images) {
  console.log('Rendering management settings (' + locale + ')');
  const strings = loadUiStrings(locale);
  const config = normalizeConfig(DEFAULT_CONFIG);
  config.indicator.text = indicatorText(config.indicator.text, locale);
  await visit(locale, {
    principal: 'local-user:documentation',
    async invoke({ command }) {
      if (command === 'learn.status') return { ok: true, notes: 0, pending: 0, lastRun: null };
      assert.equal(command, 'config.show', 'Only configuration reads are allowed');
      return { ok: true, config };
    },
  }, async ({ open, schema, page, evaluate }) => {
    const byPath = new Map(schema.fields.map(field => [field.path, field]));
    for (const name of pages) {
      const basic = basicPages.includes(name);
      const { section, height, actual } = await open(name, { basic });
      assert.equal(actual.language, locale === 'zh' ? 'zh-CN' : 'en');
      assert.equal(actual.title, strings.title);
      assert.equal(actual.heading, basic ? strings[basicHeadings[name]] : section.title);
      assert.ok(actual.fields.length, 'Empty settings view ' + name);
      assert.deepEqual(actual.tabs, [...basicPages, 'workflows', 'notes', 'signins', 'advanced']);
      assert.ok(!actual.failed && !actual.clipped, 'Layout or validation error in ' + name);
      assert.deepEqual(actual.blocked, [], 'Obscured controls in ' + name);
      assert.deepEqual(actual.clippedText, [], 'Default values truncated in ' + name);
      assert.equal(actual.resetVisible, !basic);
      if (name === 'overlay') assert.ok(actual.preview, 'Missing overlay preview');
      if (basic) assert.equal(actual.hasVisiblePaths, false, 'Basic pages must omit configuration paths');
      else assert.deepEqual(actual.fields.map(([key]) => key),
        section.paths.filter(key => !['overlay.progressX', 'overlay.progressY'].includes(key)));
      for (const [key, label, displayed] of actual.fields) {
        assert.equal(label, byPath.get(key)?.label, 'Unexpected or untranslated label for ' + key);
        const value = getConfigByPath(config, key);
        const shown = key === 'learning.mode' ? value === 'auto' : Array.isArray(value) ? value.join(', ') : typeof value === 'boolean' ? value : String(value ?? '');
        assert.equal(displayed, shown, 'Unexpected default for ' + key);
      }
      // Present the resting state of the active tab without a keyboard focus ring.
      await evaluate("document.querySelector('#wizard-nav cu-button:focus')?.blur()");
      const shot = await page('Page.captureScreenshot', { format: 'png', fromSurface: true });
      const png = Buffer.from(shot.data, 'base64');
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(png.readUInt32BE(16), width * scale);
      assert.equal(png.readUInt32BE(20), height * scale);
      images.set(name + '-' + locale + '.png', png);
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const images = new Map();
  await withSettingsBrowser(async visit => {
    for (const locale of ['zh', 'en']) await renderLocale(visit, locale, images);
  });
  // Only write once every page has passed validation.
  for (const [name, png] of images) {
    await writeFile(new URL(name, import.meta.url), png);
    console.log(name, png.readUInt32BE(16) + 'x' + png.readUInt32BE(20));
  }
}
