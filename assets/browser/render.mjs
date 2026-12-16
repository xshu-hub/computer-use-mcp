// Exercise the same public MCP tools and tab scoping used by real clients.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { browserFixture } from '../../test/browser-fixture.mjs';
import { McpTestClient } from '../../test/mcp-test-client.mjs';

const file = name => new URL(name, import.meta.url);
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript' };
const resources = new Map();
for (const [extension, type] of Object.entries(types)) {
  resources.set(extension, { type, body: await readFile(file('demo.' + extension)) });
}
const site = createServer((request, response) => {
  const route = /^\/(zh|en)\/(?:(?:orders|form)\.html|demo\.(css|js))$/.exec(request.url);
  if (!route || request.method !== 'GET') return response.writeHead(404).end();
  const { type, body } = resources.get(route[2] || 'html');
  response.writeHead(200, {
    'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; form-action 'none'; connect-src 'none'",
  });
  response.end(body);
});
const fixture = await browserFixture('off', {
  WCU_COMPUTER_USE_ENABLED: '0', WCU_IMAGE_MODE: 'file',
  ...(process.env.CHROME_PATH ? { WCU_BROWSER_EXE: process.env.CHROME_PATH } : {}),
});
const client = new McpTestClient(process.execPath, [fileURLToPath(file('../../mcp/server.mjs'))], { env: fixture.env });
async function call(action, args) {
  const result = await client.call('windows_computer_use_' + action, args);
  assert.ok(!result.isError, action + ': ' + result.content[0].text.slice(0, 800));
  return JSON.parse(result.content[0].text);
}
function scenario(lang, name) {
  const t = (zh, en) => lang === 'zh' ? zh : en;
  if (name === 'orders') {
    const target = { rowText: t('订单 42', 'Order 42'), controlType: 'checkbox' };
    return {
      steps: [
        { action: 'expect', arguments: { target: { ...target, checked: false }, count: 1 } },
        { action: 'click', arguments: { target } },
        { action: 'expect', arguments: { target: { ...target, checked: true }, count: 1 } },
      ],
      confirmation: t('已选中 1 笔订单', 'Selected 1 order'),
    };
  }
  const fields = [
    [t('项目名称', 'Project name'), t('设计工作室改造', 'Design studio refresh')],
    [t('采购物品', 'Item name'), t('外接显示器', 'Monitor')],
    [t('数量', 'Quantity'), '2'],
    [t('单价（元）', 'Unit price (CNY)'), '640'],
  ];
  return {
    steps: [
      ...fields.map(([text, value], index) => ({
        action: 'set_value', arguments: { target: { text, exact: true, controlType: index < 2 ? 'textbox' : 'spinbutton' }, value },
      })),
      { action: 'click', arguments: { target: { text: t('检查申请', 'Check request'), controlType: 'button' } } },
    ],
    confirmation: t('申请校验通过', 'Request validated'),
  };
}
async function capture(lang, name) {
  const browserSession = 'assets-' + lang + '-' + name;
  const value = 'http://127.0.0.1:' + site.address().port + '/' + lang + '/' + name + '.html';
  const { opened } = await call('set_value', { browserSession, elementId: 'agent:new-tab', value });
  const tab = { browserSession, browserTab: opened.id };
  const { steps, confirmation } = scenario(lang, name);
  const batch = await call('batch', { ...tab, steps });
  assert.equal(batch.stopReason, 'completed');
  for (const query of [confirmation, '1,280.00']) {
    const result = await call('wait_for', { ...tab, condition: 'text', query, timeoutMs: 3000 });
    assert.equal(result.verification, 'observed');
  }
  const { browserLane } = await call('list_windows', { browserSession });
  assert.deepEqual(browserLane.browsers.flatMap(browser => browser.tabs.map(tab => tab.id)), [opened.id]);
  const { screenshot } = await call('screenshot', { ...tab, maxWidth: 0 });
  const png = await readFile(screenshot.path);
  assert.equal(screenshot.delivery, 'file');
  assert.equal(png.length, screenshot.bytes);
  assert.equal(png.readUInt32BE(16), screenshot.width);
  assert.equal(png.readUInt32BE(20), screenshot.height);
  assert.ok(screenshot.width >= 1120 && screenshot.height >= 640, 'The viewport is too small to show the full demo');
  await call('close_window', { browserSession });
  return { file: name + '-' + lang + '.png', png, screenshot };
}

try {
  await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve));
  await client.init();
  const pending = ['zh', 'en'].flatMap(lang => ['orders', 'form'].map(name => capture(lang, name)));
  const results = await Promise.allSettled(pending);
  const errors = results.filter(result => result.status === 'rejected');
  if (errors.length) throw new AggregateError(errors.map(result => result.reason), 'Browser examples failed');
  for (const { value: item } of results) {
    await writeFile(file(item.file), item.png);
    console.log(item.file, item.screenshot.width + 'x' + item.screenshot.height);
  }
} finally {
  site.close();
  site.closeAllConnections();
  await client.closeAsync(5000);
  await fixture.close();
}
