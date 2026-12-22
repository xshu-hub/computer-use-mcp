// Shared by the deterministic browser benchmark and the opt-in OpenCode run.
import assert from 'node:assert/strict';
import { randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import { browserFixture } from '../browser-fixture.mjs';
import { McpTestClient } from '../mcp-test-client.mjs';
import { computeLatencyStats, REPO_ROOT } from './concurrency-harness.mjs';

export const serverEntry = path.join(REPO_ROOT, 'mcp/server.mjs');

export async function ordersSite() {
  const base = '/' + randomBytes(12).toString('hex');
  const amounts = [randomInt(11, 50), randomInt(51, 100)];
  const total = amounts[0] + amounts[1];
  const receipt = 'SAVED-' + randomBytes(6).toString('hex');
  const visits = [], submissions = [];
  const server = http.createServer((req, res) => {
    const send = (body, code = 200) => {
      res.writeHead(code, { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><title>Order review</title>${body}`);
    };
    const page = [`${base}/1`, `${base}/2`].indexOf(req.url);
    if (page >= 0 && req.method === 'GET') {
      visits.push(page + 1);
      const next = `<button onclick="location.href='2'">Next page</button>`;
      // The form POST is only released after the browser has dismissed the alert.
      const form = `<form action="save" method="post" onsubmit="alert('Saving total')">
        <label>Total amount <input name="total" required></label><button>Save total</button></form>`;
      return send(`<h1>Orders page ${page + 1} of 2</h1><table><thead><tr><th>Order</th><th>Amount</th></tr></thead>
        <tbody><tr><td>Test-${page + 1}</td><td>${amounts[page]}</td></tr></tbody></table>${page ? form : next}`);
    }
    if (req.method === 'POST' && req.url === `${base}/save`) {
      let body = '';
      req.on('data', chunk => { if (body.length < 1024) body += chunk; });
      req.on('end', () => {
        submissions.push(body);
        if (submissions.length !== 1 || body !== `total=${total}`) return send('Rejected', 409);
        res.writeHead(303, { location: `${base}/receipt` });
        res.end();
      });
      return;
    }
    if (req.method === 'GET' && req.url === `${base}/receipt` && submissions[0] === `total=${total}`) {
      return send(`<h1>${receipt}</h1><p>Recorded total ${total}</p>`);
    }
    send('Unknown fixture', 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}${base}`;
  return {
    url: `${origin}/1`, amounts, receipt,
    async verify(options) {
      assert.deepEqual([...new Set(visits)], [1, 2], 'Expected both order pages in order');
      assert.deepEqual(submissions, [`total=${total}`], 'Expected one correct form submission');
      // A second MCP server with a fresh, unrelated profile reads the committed receipt.
      const proof = await withBrowser(options, async call => {
        const browserTab = (await call('set_value', { elementId: 'new-tab', value: `${origin}/receipt` })).opened.id;
        const observed = await call('snapshot', { browserTab, includeScreenshot: false }, true);
        assert.ok(observed.includes(receipt) && observed.includes(`Recorded total ${total}`), 'Receipt read-back failed');
      });
      return { pages: 2, total, submissions: submissions.length, receiptVerified: true, verification: proof.metrics };
    },
    close() { server.close(); server.closeAllConnections(); },
  };
}

export const browserOptions = executable => ({
  WCU_COMPUTER_USE_ENABLED: '0', WCU_BROWSER_ENABLED: '1', WCU_RUN_DOMAIN_METADATA: '1',
  ...(executable && { WCU_BROWSER_APP: 'custom', WCU_BROWSER_EXE: executable }),
});

export async function withBrowser({ executable, mode = 'off' } = {}, task) {
  const fixture = await browserFixture(mode, browserOptions(executable));
  const client = new McpTestClient(process.execPath, [serverEntry], { env: fixture.env });
  const samples = [];
  async function call(tool, args, asText = false) {
    const started = performance.now();
    const result = await client.call(tool, args);
    samples.push({ tool, duration: performance.now() - started, bytes: Buffer.byteLength(JSON.stringify(result)) });
    assert.notEqual(result.isError, true, `${tool} ${result.content[0]?.text}`);
    if (asText) return result.content.map(block => block.text).join('\n');
    return JSON.parse(result.content[0].text);
  }
  try {
    await client.init();
    const started = performance.now();
    const result = await task(call, fixture.env);
    const metrics = {
      durationMs: Math.round(performance.now() - started), calls: samples.length,
      responseBytes: samples.reduce((n, sample) => n + sample.bytes, 0),
      toolLatency: computeLatencyStats(samples.map(s => s.duration)),
    };
    return { result, metrics };
  } finally {
    try { await client.closeAsync(6000); } finally { await fixture.close(); }
  }
}
