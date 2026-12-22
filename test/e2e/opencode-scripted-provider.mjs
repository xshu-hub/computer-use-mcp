// A test-only OpenAI-compatible peer. No model, credentials, or live sites.
// Supply the next tool call from actual MCP results returned through OpenCode.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';

function next(url, messages) {
  const observations = messages.filter(m => m.role === 'tool').map(m =>
    typeof m.content === 'string' ? m.content : m.content.map(p => p.text).join('\n'));
  if (observations.length > 11) throw new Error('Unexpected number of tool calls');
  if (observations.at(-1)?.startsWith('{"error":')) throw new Error(observations.at(-1).slice(0, 240));
  const json = index => JSON.parse(observations[index].split('\n')[0]);
  const tab = () => json(0).opened.id;
  const target = index => json(index).results[0].id;
  const amount = index => Number(json(index).extraction.rows[0].Amount);
  switch (observations.length) {
    case 0: return ['set_value', { elementId: 'new-tab', value: url }];
    case 1: case 4: return ['extract_table', { browserTab: tab() }];
    case 2: return ['find', { browserTab: tab(), query: 'Next page' }];
    case 3: return ['click', { elementId: target(2) }];
    case 5: return ['find', { browserTab: tab(), query: 'Total amount', controlType: 'Edit' }];
    case 6: return ['set_value', { elementId: target(5), value: String(amount(1) + amount(4)) }];
    case 7: return ['find', { browserTab: tab(), query: 'Save total', controlType: 'Button' }];
    case 8: return ['click', { elementId: target(7) }];
    case 9: return ['keypress', { browserTab: tab(), keys: ['Enter'] }];
    case 10: return ['snapshot', { browserTab: tab(), includeScreenshot: false }];
    default: return observations.at(-1).match(/SAVED-[a-f0-9]{12}/)?.[0] || 'RECEIPT_MISSING';
  }
}

// Each wave fills the quota. Close tabs only so the next wave has to reclaim
// empty workspaces. Read by the exact ID returned through OpenCode.
function parallelCalls(site, waves, messages) {
  const results = messages.filter(m => m.role === 'tool').map(m =>
    typeof m.content === 'string' ? m.content : m.content.map(p => p.text).join('\n'));
  const width = 4;
  assert.equal(results.length % width, 0, `Incomplete tool wave: ${results.length}`);
  const step = results.length / width;
  const wave = Math.floor(step / 3);
  const recent = results.slice(-width);
  for (const text of recent) assert.doesNotMatch(text, /BROWSER_\w+:|^\{"error":/);
  if (step % 3 === 0) {
    if (wave === 2) return 'WAVES_COMPLETE';
    const names = Array.from({ length: width }, (_, i) => `wave-${wave}-${i}`);
    const group = site.barrier(names, 5000);
    waves.push(group);
    return names.map(browserSession => ['set_value', { browserSession, elementId: 'agent:new-tab', value: group.url(browserSession) }]);
  }
  const offset = wave * width * 3;
  const ids = results.slice(offset, offset + width).map(text => JSON.parse(text.split('\n')[0]).opened.id);
  assert.equal(new Set(ids).size, width);
  if (step % 3 === 1) return ids.map(browserTab => ['snapshot', { browserTab, includeScreenshot: false }]);
  for (const marker of waves[wave].names) assert.equal(recent.filter(text => text.includes(`Marker ${marker}`)).length, 1);
  return ids.map(browserTab => ['close_window', { browserTab }]);
}

export async function scriptedProvider(url, parallelSite) {
  let failure;
  const waves = [];
  const server = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { messages, tools } = JSON.parse(body);
      assert.ok(req.url.endsWith('/chat/completions'));
      const plan = !tools?.length ? 'Order fixture' : parallelSite ? parallelCalls(parallelSite, waves, messages) : next(url, messages);
      const id = 'step-' + messages.length;
      const delta = { role: 'assistant' };
      if (Array.isArray(plan)) {
        delta.tool_calls = (parallelSite ? plan : [plan]).map(([action, args], index) => {
          const tool = tools.find(t => t.function.name.endsWith(action));
          assert.ok(tool, `No ${action} in available tools ${tools.map(t => t.function.name).join(',')}`);
          return { id: `${id}-${index}`, type: 'function', index, function: { name: tool.function.name, arguments: JSON.stringify(args) } };
        });
      } else delta.content = plan;
      const chunk = (data, reason = null) => `data: ${JSON.stringify({ id, model: 'orders', object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta: data, finish_reason: reason }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(chunk(delta) + chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch (error) {
      failure ??= error;
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    config: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'Fixture',
      options: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture' },
      models: { orders: { name: 'Orders' } } } },
    get failure() { return failure; },
    get measurements() { return waves.map(group => group.measure()); },
    close() { server.close(); server.closeAllConnections(); },
  };
}
