import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { buildZeroInjectionEnv } from '../m2/integration/prod-entry-framework.mjs';
import { temporaryChrome } from './temporary-chrome.mjs';
import { packageRoot } from './tools-client.mjs';

const load = name => import(pathToFileURL(path.join(packageRoot, 'mcp', name + '.mjs')));
const { createLocalUiServer, loadUiStrings } = await load('management-ui');
const { createManagementService } = await load('cli');
const { loadStartup } = await load('config');
const { appForUrl, saveNote, showAppNotesManagement, writeLearningState } = await load('experience');
const { updateWorkflowMeta, saveDraftAsWorkflow, showWorkflowManagement } = await load('test-cases');
const { createDraftObject, writeDraft } = await load('workflow-recorder');
const { inspectKeptProfiles } = await load('browser-signin-store');
const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'wcu-ui-library-')));
const browser = await temporaryChrome(path.join(root, 'temporary-ui-browser'));
const lang = ['en', 'zh'];
const action = name => '[data-action="' + name + '"]';
const tab = id => '[data-tab="' + id + '"]';
const idle = '.library[aria-busy="false"]';

async function check(locale) {
  const dir = path.join(root, locale);
  const profiles = path.join(dir, 'test-browser-data');
  const env = buildZeroInjectionEnv(dir, { WCU_BROWSER_PROFILE: profiles, WCU_CONFIG_FILE: path.join(dir, 'config.json') });
  await mkdir(dir, { recursive: true });
  await writeFile(env.WCU_CONFIG_FILE, '{}');
  const startup = loadStartup({ env, argv: [] });
  const identity = { identityKey: 'fixture-' + locale };
  const mgmt = createManagementService({ env, startup, identity });
  const previews = [];
  const readConfig = () => loadStartup({ env, argv: [] }).config.overlay;
  let pause, refuseReset = false;
  const settings = [];
  const managementService = {
    async invoke(request) {
      if (request.command === 'config.set' || request.command === 'config.reset') {
        settings.push(request.command);
        if (request.command === 'config.reset' && refuseReset) return { ok: false, error: 'FIXTURE_RESET_REFUSED' };
        if (pause && request.command === 'config.set') {
          pause.started.resolve();
          await pause.resume.promise;
        }
      }
      return mgmt.invoke(request);
    },
  };
  const options = { env, startup, identity, managementService, locale,
    onOverlayPreview({ progress }) {
      previews.push([progress, readConfig().progressWidth]);
      return { ok: true, progress };
    } };
  const ui = await createLocalUiServer(options);
  let peer;
  const page = await browser.page(ui.launchUrl);
  const { wait, until, click, fill, evaluate, query } = page;
  const strings = loadUiStrings(locale);
  const show = async (id, target = page) => {
    await target.click(tab(id));
    await target.wait(idle + '[data-library="' + id + '"]');
    const title = await target.evaluate('document.querySelector(".library h2").textContent');
    assert.equal(title, strings[{ notes: 'learnedTitle', workflows: 'learnedWorkflowsHeading', signins: 'signInStoredTitle' }[id]]);
  };
  const expectText = async (selector, expected) => {
    const value = await evaluate(query(selector) + '?.textContent');
    assert.ok(value?.includes(expected), selector + ' did not contain ' + expected + ': ' + value);
  };
  const act = async (name, target = page) => {
    await target.click(action(name));
    await target.wait(idle);
    if (name !== 'cancel') assert.equal(await target.evaluate('document.querySelector(".library-status.err")?.textContent ?? ""'), '');
  };
  const confirmation = async (name, confirm, expectFailure = false) => {
    await click(action(name));
    await wait('cu-dialog[open]');
    await click(action(confirm ? 'confirm' : 'cancel'));
    await wait(idle);
    assert.equal(await evaluate('Boolean(document.querySelector(".library-status.err"))'), expectFailure);
  };
  const reload = async () => {
    await evaluate('document.documentElement.dataset.old = "yes"');
    await page.cdp('Page.reload', { ignoreCache: true });
    await until('!document.documentElement?.dataset.old && Boolean(document.querySelector(' + JSON.stringify(idle) + '))');
  };
  const screenshot = async key => {
    if (process.env.WCU_UI_SCREENSHOTS) await page.screenshot(path.join(process.env.WCU_UI_SCREENSHOTS, locale + '-' + key + '.png'));
  };
  try {
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, mobile: false, deviceScaleFactor: 1 });
    await wait(tab('workflows'));
    const key = async (key, code = key) => {
      for (const type of ['keyDown', 'keyUp']) await page.cdp('Input.dispatchKeyEvent', { type, key, code });
    };
    const noNative = async () => assert.equal(await evaluate(
      'document.querySelectorAll("button,select,input,textarea,dialog,details,summary,option").length'), 0);
    await noNative();
    await click(tab('browser'));
    const browserApp = '[data-path="browser.app"] cu-picker';
    await wait(browserApp);
    await evaluate(query(browserApp) + '.focus()');
    await key('Enter');
    await wait('.choices:popover-open');
    await key('Home');
    await key('ArrowDown');
    await key('Enter');
    await wait('#save-status.ok');
    assert.equal(await evaluate(query(browserApp) + '.value'), 'edge');
    assert.equal(loadStartup({ env, argv: [] }).config.browser.app, 'edge');
    await click(tab('tools'));
    assert.equal(await evaluate(query('.learning-panel')), null);
    const mode = '[data-path="learning.mode"] cu-switch';
    const frequency = '[data-path="learning.frequency"] cu-picker';
    const summary = await evaluate("(async () => (await api('/api/learn?summary=1')).data)()");
    assert.deepEqual(summary, { ok: true, notes: 0, pending: 0, lastRun: null, reviewFailed: false });
    assert.equal(await evaluate(query(mode) + '.checked'), false);
    assert.equal(await evaluate(query(frequency)), null);
    await evaluate(query(mode) + '.focus()');
    await key('Enter');
    await wait(frequency);
    await wait('#save-status.ok');
    await expectText('.learning-hint', strings.clientReviewOnly);
    assert.equal(await evaluate('document.activeElement.id'), 'setting-learning.mode');
    assert.equal(loadStartup({ env, argv: [] }).config.learning.mode, 'auto');
    await click('.learning-panel .row-actions .link');
    await wait('[data-path="llm.provider"]');
    assert.equal(await evaluate(query('[data-path="llm.model"]')), null);
    await noNative();
    await fill('[data-path="llm.provider"] cu-picker', 'openai-compatible');
    await wait('#save-status.err');
    await fill('[data-path="llm.endpoint"] cu-editor', 'http://127.0.0.1:8888/v1/chat/completions');
    await fill('[data-path="llm.model"] cu-editor', 'local-fixture');
    await wait('#save-status.ok');
    assert.equal(loadStartup({ env, argv: [] }).config.llm.provider, 'openai-compatible');
    await click(tab('tools'));
    await wait('.stat-bar strong');
    await expectText('.learning-hint', strings.reviewAfter5);
    await click(frequency);
    await wait('.choices:popover-open');
    const point = await evaluate('(() => { const r = document.querySelector(".choices:popover-open [role=option]:last-child").getBoundingClientRect(); return {x:r.x+15,y:r.y+12}; })()');
    for (const type of ['mousePressed','mouseReleased']) {
      await page.cdp('Input.dispatchMouseEvent', { type, ...point, button:'left', clickCount:1 });
    }
    await wait('#save-status.ok');
    await expectText('.learning-hint', strings.reviewAfter20);
    const failedAt = Date.now();
    await writeLearningState({ lastResult: { at: failedAt, error: 'PRIVATE_TEST_ERROR' } }, env);
    await click('.learning-lead .link');
    await until(query('.learning-hint') + '.textContent.includes(' + JSON.stringify(strings.recentReviewFailed) + ')');
    const failed = await evaluate("(async () => (await api('/api/learn?summary=1')).data)()");
    assert.deepEqual(failed, { ok: true, notes: 0, pending: 0, lastRun: failedAt, reviewFailed: true });
    await writeLearningState({}, env);
    await click(mode);
    await wait('#save-status.ok');
    assert.equal(await evaluate(query(mode) + '.checked'), false);
    assert.equal(await evaluate(query(frequency)), null);
    assert.equal(loadStartup({ env, argv: [] }).config.learning.mode, 'off');
    await click(tab('advanced'));
    assert.equal(await evaluate(query('#advanced-section') + '.value'), 'changed');
    await wait('[data-path="browser.app"]');
    assert.equal(await evaluate(query('[data-path="learning.mode"]')), null);
    await evaluate(query('#btn-reset-all') + '.focus()');
    await key('Enter');
    await wait('cu-dialog[open]');
    await key('Escape');
    assert.equal(await evaluate('document.activeElement.id'), 'btn-reset-all');
    await click('#btn-reset-all');
    await click('#reset-confirm');
    await until('document.querySelector("#save-status").textContent === ' + JSON.stringify(strings.resetDone));
    await click(tab('general'));
    await click(tab('advanced'));
    await fill('#advanced-section', 'overlay');
    await wait('.preview-box');
    await expectText('#wizard-main h3', strings.overlayLayoutTitle);
    const row = key => '[data-path="' + key + '"]';
    assert.equal(await evaluate(query(row('overlay.progressX'))), null);
    await fill(row('overlay.progressPosition') + ' cu-picker', 'custom');
    await wait(row('overlay.progressX'));
    await wait('#save-status.ok');
    await fill(row('overlay.progressPosition') + ' cu-picker', 'top-right');
    await wait('#save-status.ok');
    assert.equal(await evaluate(query(row('overlay.progressX'))), null);
    const width = row('overlay.progressWidth');
    const opacity = row('overlay.progressOpacity');
    const field = selector => selector + ' cu-editor';
    const resetDone = () => until('document.querySelector("#save-status").textContent === ' + JSON.stringify(strings.resetDone));
    const defaults = readConfig();
    await fill(field(width), 479);
    await evaluate(query(field(width)) + '.focus()');
    await key('ArrowUp');
    assert.equal(await evaluate(query(field(width)) + '.getAttribute("aria-valuenow")'), '480');
    await wait('#save-status.ok');
    assert.equal(readConfig().progressWidth, 480);
    await expectText('.preview-box', '480');
    refuseReset = true;
    await fill(field(width), 500);
    await click(width + ' cu-button');
    await wait('#save-status.err');
    await expectText('#save-status', 'FIXTURE_RESET_REFUSED');
    assert.equal(await evaluate(query(field(width)) + '.value'), '480', 'refused reset shows the committed value');
    refuseReset = false;
    await fill(field(width), 512);
    await click(width + ' cu-button');
    await resetDone();
    await delay(500);
    assert.equal(readConfig().progressWidth, defaults.progressWidth, 'debounced edit must never undo Reset key');

    // An invalid sibling rejects the batch. Retain both edits and identify
    // the offending field, even if the tab is re-rendered in the meantime.
    await fill(field(opacity), 999);
    await fill(field(width), 490);
    await click(tab('general'));
    await click(tab('advanced'));
    await fill('#advanced-section', 'overlay');
    await wait('#save-status.err');
    assert.equal(await evaluate(query(field(width)) + '.value'), '490');
    assert.equal(await evaluate(query(width + ' .field-err') + '.textContent'), '');
    assert.ok(await evaluate(query(opacity + ' .field-err') + '.textContent'));
    assert.equal(readConfig().progressWidth, defaults.progressWidth);
    await fill(field(opacity), 70);
    await wait('#save-status.ok');
    assert.equal(readConfig().progressWidth, 490);
    assert.equal(readConfig().progressOpacity, 70);
    await expectText('.preview-box', '70%');
    await fill(field(opacity), 75);
    await fill(field(width), 510);
    await click(width + ' cu-button');
    await wait('#save-status.ok');
    assert.equal(readConfig().progressWidth, defaults.progressWidth);
    assert.equal(readConfig().progressOpacity, 75, 'reset preserves an unrelated edit');

    // Pause an already dispatched write. A reset must commit after it.
    pause = { started: Promise.withResolvers(), resume: Promise.withResolvers() };
    settings.length = 0;
    try {
      await fill(field(width), 520);
      await Promise.race([pause.started.promise, delay(10000, null, { ref: false }).then(() => { throw Error('write did not start'); })]);
      await click(width + ' cu-button');
    } finally {
      pause.resume.resolve();
      pause = null;
    }
    await resetDone();
    assert.deepEqual(settings, ['config.set', 'config.reset']);
    assert.equal(readConfig().progressWidth, defaults.progressWidth);

    // The preview callback observes the saved layout, without displaying a
    // native overlay or sending control messages to any local instance.
    await fill(field(width), 540);
    await click('#wizard-main .row-actions cu-button.primary');
    await until('document.querySelector("#wizard-main pre").textContent.includes("true")');
    await click('#wizard-main .row-actions cu-button:not(.primary)');
    await until('document.querySelector("#wizard-main pre").textContent.includes("false")');
    assert.deepEqual(previews, [[true, 540], [false, 540]]);
    await click('#btn-reset-all');
    await wait('#reset-dialog[open]');
    await expectText('#reset-question', strings.resetConfirm);
    await click('#reset-cancel');
    assert.equal(readConfig().progressWidth, 540);
    await fill(field(width), 555);
    await click('#btn-reset-all');
    await click('#reset-confirm');
    await resetDone();
    await delay(500);
    assert.deepEqual(readConfig(), defaults);
    for (const [id, key] of [['workflows','libraryEmptyWorkflows'], ['notes','learnedNone'], ['signins','signInStoredEmpty']]) {
      await show(id);
      await expectText('.library-list', strings[key]);
    }
    const app = appForUrl('https://local-billing.example.test/invoices');
    const other = appForUrl('https://different-example.test/reports');
    const text = 'Only the selected site <i>keeps</i> this note.';
    const { note } = await saveNote(app, { text }, env);
    await saveNote(other, { text: 'Preserve unrelated note' }, env);
    const notes = () => showAppNotesManagement(app.key, env);
    const name = 'Billing-' + locale;
    const draft = createDraftObject({
      expectedOrigin: 'https://local-billing.example.test',
      expectedRoute: 'https://local-billing.example.test/invoices',
      steps: [
        { type: 'navigate', urlTemplate: 'https://local-billing.example.test/invoices', origin: 'https://local-billing.example.test' },
        { type: 'click', selector: '#refresh', textHint: 'Refresh', risky: false },
      ],
    });
    await writeDraft(draft, env);
    await saveDraftAsWorkflow({ draftId: draft.draftId, name, description: 'Check invoices' }, env);
    await updateWorkflowMeta(name, { needsRecheck: true, lastFailureReason: 'Page changed' }, env);
    const workflow = () => showWorkflowManagement(name, env);
    for (const id of ['kept-edge', 'kept-allowlist-chrome']) await mkdir(path.join(profiles, id), { recursive: true });
    const listed = () => inspectKeptProfiles({ env }).profiles;
    assert.equal(listed().length, 2);
    await show('workflows');
    await act('show');
    await expectText('pre', '#refresh');
    await screenshot('workflow');
    await fill('[name="aliases"]', 'weekly, invoices');
    await fill('[name="description"]', 'Check weekly invoices');
    await act('save');
    assert.equal((await workflow()).description, 'Check weekly invoices');
    assert.deepEqual((await workflow()).aliases, ['weekly', 'invoices']);
    await act('disable');
    await reload();
    await wait(action('enable'));
    assert.equal((await workflow()).disabled, true);
    await act('enable');
    await act('show');
    await act('recheck');
    assert.equal((await workflow()).needsRecheck, false);

    // Two separate, authenticated UI clients point at the same temporary stores.
    peer = await createLocalUiServer(options);
    const second = await browser.page(peer.launchUrl);
    await show('workflows', second);
    await act('show', second);
    await act('show');
    await second.fill('[name="aliases"]', 'fresh');
    await act('save', second);
    await fill('[name="aliases"]', 'stale');
    await click(action('save'));
    await wait(idle);
    await expectText('.library-status.err', strings.libraryConflict);
    assert.deepEqual((await workflow()).aliases, ['fresh']);
    await act('refresh');
    await confirmation('delete', false);
    assert.equal((await workflow()).name, name);
    await confirmation('delete', true);
    await reload();
    await expectText('.library-list', strings.libraryEmptyWorkflows);

    await show('notes');
    await fill('[name="appKey"]', app.key);
    await expectText('article', text);
    const totals = await evaluate("(async () => (await api('/api/learn?summary=1')).data)()");
    assert.deepEqual(totals, { ok: true, notes: 2, pending: 0, lastRun: null, reviewFailed: false });
    assert.equal(await evaluate('document.querySelectorAll("article i").length'), 0);
    await act('show');
    await fill('[name="text"]', 'Use the account filter first');
    await noNative();
    await fill('[name="kind"]', 'avoid');
    await act('save');
    assert.equal((await notes()).notes[0].kind, 'avoid');
    await act('disable');
    assert.equal((await notes()).notes[0].off, true);
    await act('enable');
    await show('notes', second);
    await second.fill('[name="appKey"]', app.key);
    await act('show', second);
    await act('show');
    await screenshot('notes');
    await second.fill('[name="text"]', 'Peer note');
    await act('save', second);
    await fill('[name="text"]', 'Stale note');
    await click(action('save'));
    await wait(idle);
    await expectText('.library-status.err', strings.libraryConflict);
    assert.equal((await notes()).notes[0].text, 'Peer note');
    await act('refresh');
    await confirmation('delete', false);
    assert.equal((await notes()).notes[0].id, note.id);
    await confirmation('delete', true);
    assert.equal((await showAppNotesManagement(other.key, env)).notes[0].text, 'Preserve unrelated note');
    await reload();
    assert.equal(await evaluate('document.querySelector(".library").textContent.includes("Peer note")'), false);
    await second.close();

    await show('signins');
    await expectText('.library-list', strings.signInStoredSharedLabel);
    await screenshot('profiles');
    await confirmation('clear', false);
    assert.equal(listed().length, 2);
    await click(action('clear-all'));
    await wait('cu-dialog[open]');
    await mkdir(path.join(profiles, 'kept-site-edge-' + 'a'.repeat(24)));
    assert.equal(listed().length, 3);
    await click(action('confirm'));
    await wait(idle);
    await expectText('.library-status.err', strings.libraryConflict);
    assert.equal(listed().length, 3);
    await act('refresh');
    const first = listed()[0].id;
    await expectText('article', first);
    await confirmation('clear', true);
    assert.ok(!existsSync(path.join(profiles, first)));
    assert.equal(listed().length, 2);
    await confirmation('clear-all', false);
    assert.equal(listed().length, 2);
    await confirmation('clear-all', true);
    await reload();
    await expectText('.library-list', strings.signInStoredEmpty);
    assert.equal(listed().length, 0);
    await click('#btn-locale');
    await until('document.documentElement.lang.startsWith(' + JSON.stringify(locale === 'en' ? 'zh' : 'en') + ')');
    await wait(idle);
    await expectText('.library-list', loadUiStrings(locale === 'en' ? 'zh' : 'en').signInStoredEmpty);
    await page.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 860, mobile: true, deviceScaleFactor: 1 });
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), 'mobile horizontal overflow');
    console.log(JSON.stringify({ locale, settings: true, previews: previews.length, workflows: true, notes: true, profiles: true, staleRejected: 3 }));
  } finally { await page.close(); await peer?.close(); await ui.close(); }
}

try {
  const { TakeoverControl } = await load('takeover');
  const layoutFile = path.join(root, 'layout.json');
  const control = new TakeoverControl({ testMode: true, layoutFile, stateFile: path.join(root, 'state.json'),
    config: { progressOverlayEnabled: true, progressOverlayPosition: 'custom', progressOverlayX: 80 } });
  const reports = new Map();
  const base = { progressOverlayX: 80 };
  await Promise.all([120, 140].map(progressOverlayX => control.saveLayout({ progressOverlayX }, base, reports)));
  // A different render cannot overwrite the drag using the old baseline.
  await control.saveLayout({ progressOverlayX: 160 }, base, new Map());
  assert.equal(JSON.parse(await readFile(layoutFile, 'utf8')).patch.progressOverlayX, 140);
  for (const locale of lang) await check(locale);
  assert.deepEqual(browser.errors, []);
} finally {
  await browser.close();
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
