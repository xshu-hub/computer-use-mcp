// Bilingual UI copy, display budget, placeholder parity, de-branding, and
// extension locale audit (M3 D2, C-188).
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readJson = rel => JSON.parse(fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8'));
const readText = rel => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

const pkg = readJson('package.json');
const projectUrl = pkg.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
const dict = {
  zh: readJson('client/strings/zh.json'),
  en: readJson('client/strings/en.json'),
};

assert.deepEqual(Object.keys(dict.zh).sort(), Object.keys(dict.en).sort(), 'zh.json and en.json must have identical keys');

const placeholders = value => [...String(value).matchAll(/\{[a-zA-Z0-9_]+\}/g)].map(m => m[0]).sort();
for (const key of Object.keys(dict.en)) {
  assert.equal(typeof dict.en[key], 'string', `en.${key} must be a string`);
  assert.equal(typeof dict.zh[key], 'string', `zh.${key} must be a string`);
  assert.deepEqual(placeholders(dict.en[key]), placeholders(dict.zh[key]), `Placeholder mismatch for ${key}`);
}

for (const locale of ['zh', 'en']) {
  const { signInStepHidden, browserVisible } = dict[locale];
  assert.ok(signInStepHidden.includes(browserVisible), `${locale} sign-in guide must use the window toggle label`);
}

// Required M3 wizard / LLM / Overlay / Updater bilingual keys
const requiredM3Keys = [
  'localeLabel', 'localeEn', 'localeZh', 'localeSwitched',
  'basicGeneral', 'basicBrowser', 'basicTools', 'basicSafety', 'basicAdvanced',
  'basicToolList', 'basicSearch', 'basicSearchResult', 'basicNoResults',
  'askAgentTitle', 'askAgentIntro', 'askAgentVision', 'askAgentExtensionStore', 'askAgentExtensionLocal',
  'extensionNeedsServer', 'extensionNeedsUpdate', 'extensionUpdatePending',
  'sectionTools', 'sectionPolicy', 'sectionConcurrency', 'sectionPrivacy', 'sectionFailsafe', 'sectionGuard',
  'sectionGeneral', 'sectionBrowser', 'sectionExtension',
  'sectionVision', 'sectionLlm', 'sectionOverlay', 'sectionUpdate',
  'llmProvider', 'llmEndpoint', 'llmModel', 'llmCredentialRef', 'llmMaxTokens', 'llmTimeoutMs',
  'overlayLayoutTitle', 'overlayProgressPreviewBtn', 'progressModeSource', 'progressModeSummary',
  'updateStageBtn', 'updateApplyBtn', 'updateRollbackBtn', 'updateStatusBtn', 'updateAutoDisabledNote',
];
for (const key of requiredM3Keys) {
  assert.ok(key in dict.en && key in dict.zh, `Missing required M3 UI key: ${key}`);
}

const budgetErrors = [];
function checkProjectLinks(text, context) {
  for (const [url] of text.matchAll(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+/gi)) {
    assert.equal(url, projectUrl, context + ' should link to the project repository');
  }
}
for (const [locale, entries] of Object.entries(dict)) {
  assert.equal(entries.updateHelpUrl, pkg.homepage);
  assert.ok(entries.indicatorDefault.startsWith('Computer Use MCP '));
  for (const [key, value] of Object.entries(entries)) {
    let limit;
    if (/(?:Hint)$/.test(key)) limit = locale === 'zh' ? 45 : 140;
    if (/(?:Info)$/.test(key)) limit = locale === 'zh' ? 50 : 160;
    if (/^(?:attachStep[12]|attachRisk[12]|signInStep\w+|signInRisk[123]|firefoxNotice|modeQuietNote\d)$/.test(key)) limit = locale === 'zh' ? 60 : 170;
    if (/^(?:progressSync|previewTitle|clearShortcutTitle)$/.test(key)) limit = locale === 'zh' ? 30 : 100;
    if (/^(?:progressModeSource|progressModeSummary|browserApp_\w+)$/.test(key)) limit = locale === 'zh' ? 16 : 28;
    if (limit && [...value].length > limit) budgetErrors.push(`${locale}.${key}: ${[...value].length}>${limit}`);
    checkProjectLinks(value, locale + '.' + key);
  }
}
assert.deepEqual(budgetErrors, [], 'UI copy must fit its display budget');

// Verify extension locales & popup text alignment with generic computer-use-mcp brand
const popup = readText('extension/popup.html');
const manifest = readJson('extension/manifest.json');
const english = readJson('extension/_locales/en/messages.json');
const version = pkg.version;
assert.equal(manifest.description, '__MSG_description__');
assert.equal(manifest.name, '__MSG_name__');
assert.equal(manifest.action.default_title, '__MSG_name__');
checkProjectLinks(popup, 'Computer Use MCP popup');

for (const locale of ['en', 'zh_CN']) {
  const strings = readJson('extension/_locales/' + locale + '/messages.json');
  const displayName = 'Computer Use MCP';
  assert.equal(strings.name.message, displayName);
  const ui = locale === 'en' ? dict.en : dict.zh;
  for (const prompt of [ui.askAgentExtensionStore, ui.askAgentExtensionLocal]) {
    assert.ok(prompt.includes(pkg.name), 'Extension installation should name this project');
    assert.ok(prompt.includes(strings.popup_allow.message), 'The setup prompt should quote the current browser permission label');
    assert.ok(prompt.includes(strings.popup_allow_tab.message), 'The setup prompt should quote the current tab permission label');
  }
  assert.ok(ui.extensionCheckPopup.includes(strings.popup_allow.message));
  assert.ok(ui.extensionRisk1.includes(strings.popup_allow_tab.message));
  assert.ok(ui.extensionEnableStep2.includes(displayName));
  const privacy = readText('docs/browser-extension-privacy.md');
  for (const key of ['popup_allow', 'popup_allow_tab', 'popup_allow_site', 'popup_allow_record', 'scope_tab', 'scope_site', 'scope_session', 'scope_always']) {
    assert.ok(privacy.includes(strings[key].message), locale + ' privacy notice should quote ' + key);
  }
  for (const mode of ['tab', 'site', 'session', 'always']) {
    assert.ok(strings['scope_note_' + mode]?.message, locale + ' is missing the access description for ' + mode);
  }
  assert.ok(ui.askAgentVision.includes(pkg.name));
  assert.ok(strings.description.message.includes('Computer Use MCP'));
  assert.deepEqual(Object.keys(strings.tab_approval_hint.placeholders).sort(), ['action', 'name']);
  assert.deepEqual(Object.keys(strings).sort(), Object.keys(english).sort());
  for (const match of popup.matchAll(/data-text="([^"]+)"/g)) {
    assert.ok(strings[match[1]]?.message, `${locale} lacks popup text for ${match[1]}`);
  }
  assert.ok([...strings.description.message].length <= 132, 'Store summary must fit in both languages');
  for (const [k, entry] of Object.entries(strings)) {
    checkProjectLinks(entry.message, locale + '.' + k);
  }
}

const basicFields = {
  general: ['computerUseEnabled', 'browser.enabled'],
  browser: ['browser.app', 'browser.visible', 'browser.signIn', 'browser.extension'],
  tools: ['learning.mode'],
  failsafe: ['policy.approvalMode', 'failsafe.cornerEnabled'],
};
const fieldPaths = view => view.fields.map(([key]) => key);

// Executed in the isolated browser. Exercise the same events as an edit.
function changeControl(selector, value) {
  const control = document.querySelector(selector);
  if (!control) throw new Error('Missing control ' + selector);
  if (control.matches('cu-switch')) {
    if (control.checked !== value) control.click();
  } else {
    control.value = value;
    if (control.value !== value) throw new Error('Missing option for ' + selector);
    control.dispatchEvent(new Event(control.tagName === 'CU-PICKER' ? 'change' : 'input', { bubbles: true }));
  }
}

async function checkNavigation({ inspect, open, schema, page, evaluate, waitFor, nextEvent }, set) {
  const initial = await inspect();
  assert.equal(initial.active, 'general');
  assert.deepEqual(fieldPaths(initial), basicFields.general);
  assert.equal(initial.hasVisiblePaths, false);
  const ids = schema.advanced.map(s => s.id);
  const hidden = new Set(['overlay.progressX', 'overlay.progressY', 'tools.enabledTools',
    'llm.endpoint', 'llm.model', 'llm.credentialRef']);
  const all = schema.advanced.flatMap(s => s.paths);
  assert.equal(all.length, 31);
  assert.equal(new Set(all).size, all.length);
  assert.equal(schema.fields.length, 92);
  assert.ok(all.every(key => schema.fields.some(f => f.path === key)));
  assert.deepEqual(fieldPaths((await open('changed')).actual), []);
  assert.equal(ids.length, 7);
  for (const pageWidth of [390, 1180]) {
    for (const [tab, fields] of Object.entries(basicFields)) {
      const { actual } = await open(tab, { basic: true, pageWidth });
      assert.deepEqual(actual.tabs, [...Object.keys(basicFields), 'workflows', 'notes', 'signins', 'advanced']);
      assert.deepEqual(fieldPaths(actual), fields);
      assert.equal(actual.resetVisible, false, 'Reset all belongs in advanced settings');
      assert.equal(actual.hasVisiblePaths, false, actual.heading);
      assert.ok(!actual.clipped, tab + ' overflows at ' + pageWidth);
      assert.deepEqual(actual.clippedText, [], tab + ' cuts off a default value at ' + pageWidth);
      assert.deepEqual(actual.blocked, [], tab + ' has unreachable controls at ' + pageWidth);
    }
    const seen = [];
    for (const id of ids) {
      const { section, actual } = await open(id, { pageWidth });
      assert.equal(actual.heading, section.title);
      assert.equal(actual.resetVisible, true);
      assert.deepEqual(actual.options, ['changed', ...ids]);
      const visible = section.paths.filter(key => !hidden.has(key));
      assert.deepEqual(fieldPaths(actual), visible);
      assert.equal(actual.hasVisiblePaths, false, actual.heading);
      const menus = await evaluate(`[...document.querySelectorAll('.field-row cu-picker')].map(picker => ({
        path: picker.closest('.field-row').dataset.path,
        choices: picker.options.map(({ value, node }) => [value, node.textContent]),
        value: picker.value, caption: picker.caption.textContent
      }))`);
      const enums = visible.map(key => schema.fields.find(field => field.path === key)).filter(field => field.type === 'enum');
      assert.deepEqual(menus.map(menu => menu.path), enums.map(field => field.path));
      for (const [index, field] of enums.entries()) {
        const menu = menus[index];
        assert.deepEqual(menu.choices, field.values.map(value => [value, field.valueLabels[value]]), field.path);
        assert.equal(menu.caption, field.valueLabels[menu.value], field.path);
      }
      assert.ok(!actual.clipped, id + ' overflows at ' + pageWidth);
      assert.deepEqual(actual.clippedText, [], id + ' cuts off a default value at ' + pageWidth);
      assert.deepEqual(actual.blocked, [], id + ' has unreachable controls at ' + pageWidth);
      seen.push(...fieldPaths(actual));
    }
    assert.deepEqual(seen, all.filter(key => !hidden.has(key)));
  }
  await open('extension');
  if (initial.language === 'zh-CN') {
    await set('#settings-search', '临时隔离环境');
    await waitFor('.field-row[data-path="concurrency.signInPolicy"]');
    assert.deepEqual(fieldPaths(await inspect()), ['concurrency.signInPolicy']);
  }
  await set('#settings-search', 'concurrency.maxBrowserSessions');
  await waitFor('.field-row[data-path="concurrency.maxBrowserSessions"]');
  assert.deepEqual(fieldPaths(await inspect()), ['concurrency.maxBrowserSessions']);
  await set('#settings-search', 'desktopQueue');
  assert.deepEqual(fieldPaths(await inspect()), []);
  await set('#settings-search', 'concurrency.desktopQueueTimeoutMs');
  assert.deepEqual(fieldPaths(await inspect()), ['concurrency.desktopQueueTimeoutMs']);
  await set('#settings-search', '');
  await waitFor('.field-row[data-path="browser.downloadsDir"]');
  assert.equal((await inspect()).section, 'extension');

  // Cancel the reset without changing settings.
  await evaluate("document.getElementById('btn-reset-all').click()");
  await waitFor('#reset-dialog[open]');
  await evaluate("document.getElementById('reset-cancel').click()");
  assert.equal(await evaluate("document.getElementById('reset-dialog').open"), false);
}

async function checkDependencies({ open, inspect, waitFor }, set) {
  const change = (key, value) => set('.field-row[data-path="' + key + '"] :is(cu-switch, cu-editor, cu-picker)', value);
  const basic = tab => open(tab, { basic: true });
  const saved = () => waitFor('#save-status.ok');
  await basic('general');
  await change('computerUseEnabled', false);
  assert.deepEqual(fieldPaths(await inspect()), basicFields.general);
  await basic('browser');
  const { actual } = await basic('general');
  assert.equal(actual.fields.find(([key]) => key === 'computerUseEnabled')[2], false, 'A pending edit must survive navigation');
  await saved();
  await change('computerUseEnabled', true);
  assert.deepEqual(fieldPaths(await inspect()), basicFields.general);
  await saved();

  await basic('browser');
  await change('browser.app', 'custom');
  assert.ok(fieldPaths(await inspect()).includes('browser.path'));
  await change('browser.app', 'default');
  assert.deepEqual(fieldPaths(await inspect()), basicFields.browser);
  await change('browser.signIn', true);
  const signIn = fieldPaths(await inspect());
  assert.ok(signIn.includes('browser.signInMode') && !signIn.includes('browser.signInSites'));
  await change('browser.signInMode', 'allowlist');
  const sites = fieldPaths(await inspect());
  assert.ok(sites.includes('browser.signInSites') && sites.includes('browser.signInIsolation'));
  await change('browser.signIn', false);
  assert.deepEqual(fieldPaths(await inspect()), basicFields.browser);
  await saved();

  await open('tools');
  await change('tools.preset', 'custom');
  assert.ok((await inspect()).toolsVisible);
  await basic('tools');
  await change('learning.mode', true);
  assert.ok(fieldPaths(await inspect()).includes('learning.frequency'));
  await saved();
  const changed = fieldPaths((await open('changed')).actual);
  assert.ok(changed.includes('learning.mode') && changed.includes('tools.preset'));
  assert.ok(!changed.includes('browser.signIn') && !changed.includes('computerUseEnabled'));
}

// Opt in with --browser to exercise the actual management page and save path
// against a separate temporary file for each language.
const checkBrowser = process.argv.includes('--browser');
if (checkBrowser) {
  const { withSettingsBrowser } = await import('../assets/ui/render.mjs');
  const { readConfigFile, setConfigValue } = await import('../mcp/config.mjs');
  const { normalizeConfig, TOOL_NAMES } = await import('../mcp/settings.mjs');
  const { join } = await import('node:path');
  await withSettingsBrowser(async (visit, root) => {
    for (const locale of ['zh', 'en']) {
      const file = join(root, 'settings-' + locale + '.json');
      const writes = [];
      await visit(locale, {
        principal: 'local-user:settings-ui-test',
        async invoke({ command, payload }) {
          if (command === 'learn.status') return { ok: true, notes: 0, pending: 0, lastRun: null };
          if (command === 'config.show') return { ok: true, config: normalizeConfig(readConfigFile(file).data ?? {}) };
          if (command === 'browser.extension' && payload.action === 'status') return { ok: true };
          writes.push({ command, ...payload });
          assert.equal(command, 'config.set');
          return { ok: true, ...setConfigValue(file, payload.path, payload.value) };
        },
      }, async context => {
        const { open, evaluate, page, waitFor } = context;
        const set = (selector, value) => evaluate('(' + changeControl + ')(' + JSON.stringify(selector) + ',' + JSON.stringify(value) + ')');
        await checkNavigation(context, set);
        assert.deepEqual(writes, [], 'Navigation, search and cancelled resets must not write settings');
        await checkDependencies(context, set);
        const allowed = new Set(['computerUseEnabled', 'browser.app', 'browser.signIn', 'browser.signInMode', 'tools.preset', 'learning.mode']);
        assert.ok(writes.every(entry => entry.command === 'config.set' && allowed.has(entry.path)), 'Hidden fields must stay untouched');
        const saved = readConfigFile(file).data;
        assert.equal(saved.computerUseEnabled, true);
        assert.equal(saved.browser.signIn, false);
        assert.equal(saved.tools.preset, 'custom');
        assert.equal(saved.learning.mode, 'auto');
        writes.length = 0;
        const { actual } = await open('tools');
        assert.equal(actual.heading, dict[locale].advancedWork);
        assert.ok(actual.toolsVisible, 'All enabled tools must fit without scrolling');
        const editor = "document.querySelector('.tool-list cu-editor')";
        assert.equal(await evaluate(editor + '.value'), TOOL_NAMES.join(', '));
        async function edit(text) {
          await evaluate(editor + '.select()');
          await page('Input.insertText', { text });
          await evaluate(editor + '.blur()');
          await waitFor('#save-status.ok, #save-status.err');
        }
        for (const [text, expected] of [
          ['health, snapshot , find', ['health', 'snapshot', 'find']],
          [' health,\r\n\n click \n wait_for, ', ['health', 'click', 'wait_for']],
          [TOOL_NAMES.join('\n'), TOOL_NAMES],
        ]) {
          await edit(text);
          assert.deepEqual(writes.at(-1), { command: 'config.set', path: 'tools.enabledTools', value: expected });
          assert.deepEqual(readConfigFile(file).data.tools.enabledTools, expected);
          await open('policy');
          await open('tools');
          assert.equal(await evaluate(editor + '.value'), expected.join(', '));
        }
        await edit('health\nunknown_tool');
        assert.ok(await evaluate("!!document.querySelector('.tool-list .field-err:not(:empty)')"));
        assert.equal(writes.length, 3, 'Unknown tools must be rejected before saving');
      });
    }
  });
}

console.log(JSON.stringify({
  passed: true,
  localeKeys: Object.keys(dict.zh).length,
  version,
  copyBudgets: true,
  debranded: true,
  ...(checkBrowser && { basicSettings: true, advancedSettings: true, narrowLayout: true, multilineTools: true }),
}));
