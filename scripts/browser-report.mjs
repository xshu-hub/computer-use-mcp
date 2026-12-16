// Rebuild the published timing tables from archived samples, without launching a browser.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const reportPath = new URL('../docs/impl/browser-performance.md', import.meta.url);
const samplesPath = new URL('../docs/impl/browser-performance-samples.json', import.meta.url);
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const tableHead = '| 模式 | 步骤 | 中位数（毫秒） | 中位耗时变化 | P95（毫秒） |';
const table = rows => [tableHead, '| --- | --- | ---: | ---: | ---: |', ...rows].join('\n');
const columns = {
  coldOpen: '首次开页', batch: '点击并校验', find: '查找控件', tree: '读取页面树', waitFor: '等待文本',
  list: '列出标签页', screenshot: '截图', warmOpen: '再次开页', close: '关闭',
};

function summarize(values) {
  assert.ok(values.length && values.every(ms => Number.isFinite(ms) && ms > 0), 'Expected non-empty positive timings');
  const a = [...values].sort((x, y) => x - y);
  const n = a.length;
  return { median: (a[(n - 1) >> 1] + a[n >> 1]) / 2, p95: a[Math.ceil(n * 0.95) - 1] };
}

function row(mode, label, before, after) {
  assert.equal(before.length, after.length, 'Unmatched samples for ' + label);
  const a = summarize(before);
  const b = summarize(after);
  const percent = (b.median / a.median - 1) * 100;
  const change = Math.abs(percent) < 0.05 ? '0.0%' : (percent > 0 ? '+' : '') + percent.toFixed(1) + '%';
  const pair = key => format.format(a[key]) + ' → ' + format.format(b[key]);
  return '| ' + [mode, label, pair('median'), change, pair('p95')].join(' | ') + ' |';
}

function firefoxScreenshotTable(shots) {
  assert.deepEqual(shots.map(shot => shot.maxWidth), [320, 640]);
  const rows = shots.map(({ maxWidth, bytesPerPng, nativeScreenshot, scaledScreenshot }) => {
    const bytes = [bytesPerPng.native, bytesPerPng.scaled];
    assert.ok(bytes.every(value => Number.isSafeInteger(value) && value > 0), 'Invalid PNG byte count');
    const medians = [nativeScreenshot, scaledScreenshot].map(values => {
      assert.equal(values.length, 12, 'Expected twelve screenshots per width');
      return summarize(values).median;
    });
    return '| ' + [maxWidth, ...bytes, ...medians].map(value => format.format(value)).join(' | ') + ' |';
  });
  return [
    '| 最大宽度 | 原图字节数 | 预览字节数 | 原图耗时（毫秒） | 预览耗时（毫秒） |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...rows,
  ].join('\n');
}

export function browserReport(markdown, data) {
  assert.equal(data.browser.length, 14, 'Expected the four published scenarios in all modes');
  assert.equal(data.environment.unit, 'ms');
  assert.equal(data.environment.p95, 'nearest-rank');
  const clients = [4, 8].map(n => {
    const { before, after } = data.attach[n];
    assert.equal(before.attachMs.length, 4, 'Expected four connection measurements');
    return row('共享服务', n + ' 个客户端连接', before.attachMs, after.attachMs);
  });
  const { server, cli } = data.startupMs;
  for (const entry of [server, cli]) assert.equal(entry.before.length, 32, 'Expected 32 startup measurements');
  clients.push(row('stdio', '服务入口启动至工具列表', server.before, server.after),
    row('stdio', '命令行启动至工具列表', cli.before, cli.after));
  const tables = [table(clients)];
  for (const scenario of ['orders', 'forms', 'frames', 'firefox']) {
    const rows = [];
    const bidi = scenario === 'firefox';
    const steps = bidi ? { find: columns.find, tree: columns.tree, wait_for: '等待控件' } : columns;
    for (const [mode, label] of Object.entries(bidi ? { bidi: 'BiDi' } : { auto: '共享服务', off: '直连' })) {
      const pair = ['before', 'after'].map(variant => {
        const matches = data.browser.filter(g => g.scenario === scenario && g.mode === mode && g.variant === variant);
        assert.equal(matches.length, 1, 'Missing or duplicate group for ' + [scenario, mode, variant].join('/'));
        return matches[0].runs;
      });
      const rounds = bidi ? 10 : scenario === 'orders' ? 8 : 6;
      for (const runs of pair) {
        assert.equal(runs.length, scenario === 'orders' ? 4 : 3, 'Unexpected run count for ' + scenario);
        for (const run of runs) {
          for (const key of Object.keys(steps)) {
            const n = ['coldOpen', 'warmOpen', 'close'].includes(key) ? 1 : rounds;
            assert.equal(run[key]?.length, n, 'Unexpected sample count for ' + [scenario, mode, key].join('/'));
          }
        }
      }
      for (const [key, name] of Object.entries(steps)) {
        rows.push(row(label, name, ...pair.map(runs => runs.flatMap(run => run[key]))));
      }
    }
    tables.push(table(rows));
  }
  let index = 0;
  const output = markdown.replace(/^\| 模式 \| 步骤 \| [^\n]+(?:\n\|[^\n]+)+/gm, () => tables[index++]);
  assert.equal(index, tables.length, 'Unexpected timing table count');
  const imageTable = /^\| 最大宽度 \| [^\n]+(?:\n\|[^\n]+)+/gm;
  assert.equal(output.match(imageTable)?.length, 1, 'Expected one Firefox screenshot table');
  return output.replace(imageTable, firefoxScreenshotTable(data.firefoxScreenshots));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const current = readFileSync(reportPath, 'utf8').replaceAll('\r\n', '\n');
  const updated = browserReport(current, JSON.parse(readFileSync(samplesPath, 'utf8')));
  if (process.argv.includes('--write')) {
    if (updated !== current) writeFileSync(reportPath, updated);
  } else {
    assert.ok(updated === current, 'Rebuild timing tables with node scripts/browser-report.mjs --write');
  }
}
