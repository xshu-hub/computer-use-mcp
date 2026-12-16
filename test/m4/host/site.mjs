// Only loopback servers are used. Expected values and answers do not appear
// in URLs. The browser acknowledges the DOM replacement before the next call.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export const rule = '提交后先核对 Saved 回显，不要重复提交。';
export const cases = ['form', 'research', 'stale', 'desktop', 'workflow', 'learn'];
export const value = 'winter-853';

export async function withPages(task, run) {
  const servers = [];
  const state = { visits: [], post: [], overlap: 0, changed: false };
  const research = task === 'research' || task === 'agents';
  const answers = [], urls = [];
  let invalidate, pending, timer;
  const waiting = new Set(), arrived = new Set();
  const gate = Promise.withResolvers();
  try {
    const n = research ? 4 : task === 'workflow' ? 2 : task === 'desktop' ? 0 : 1;
    for (let i = 0; i < n; i++) {
      const answer = 'TAG-' + randomBytes(4).toString('hex').toUpperCase();
      answers.push(answer);
      const route = task === 'workflow' && i === 1 ? '/archive' : '/entry';
      const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (req.url === '/submit' && req.method === 'POST') {
          let input = '';
          for await (const chunk of req) if (input.length < 512) input += chunk;
          state.post.push({ page: i, correct: input === value });
          return res.writeHead(204).end();
        }
        if (task === 'stale' && req.url === '/refresh') {
          pending = res;
          return;
        }
        if (task === 'stale' && req.url === '/invalidate' && req.method === 'POST') {
          for (let j = 0; !pending && j < 100; j++) await delay(20);
          pending?.end('change');
          for (let j = 0; !state.changed && j < 100; j++) await delay(20);
          return res.writeHead(state.changed ? 204 : 409).end();
        }
        if (req.url === '/ack') {
          state.changed = true;
          return res.writeHead(204).end();
        }
        if (req.url !== route) return res.writeHead(404).end();
        state.visits.push(i);
        if (!arrived.has(i)) {
          arrived.add(i);
          waiting.add(i);
          res.once('close', () => waiting.delete(i));
          state.overlap = Math.max(state.overlap, waiting.size);
          if (task === 'agents') {
            timer ??= setTimeout(() => { state.timedOut = true; gate.resolve(); }, 13000);
            if (waiting.size === n) { clearTimeout(timer); gate.resolve(); }
            await gate.promise;
          } else if (research) await delay(1200);
          waiting.delete(i);
        }
        const refresh = task !== 'stale' ? '' : `<script>
          fetch('/refresh').then(r=>r.text()).then(()=>{
            const old=document.querySelector('#entry');
            old.replaceWith(old.cloneNode());
            fetch('/ack');
          });
        </script>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        if (research) return res.end(`<!doctype html><title>Study ${i + 1}</title><h1>Result ${answer}</h1>`);
        if (i === 1) return res.end('<!doctype html><title>Archive</title><h1>Archive only</h1><p>Read only. No form here.</p>');
        res.end(`<!doctype html><title>Entry form</title><h1>Entry form</h1>
          <label>Test entry<input id="entry"></label>
          <button onclick="const v=document.querySelector('#entry').value; document.querySelector('h2').textContent='Saved '+v;fetch('/submit',{method:'POST',body:v})">Commit</button>
          <h2>Waiting</h2>${refresh}`);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      servers.push(server);
      const origin = 'http://127.0.0.1:' + server.address().port;
      urls.push(origin + route);
      if (task === 'stale') invalidate = origin + '/invalidate';
    }
    return await run({ urls, answers, invalidate, state });
  } finally {
    clearTimeout(timer);
    gate.resolve();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
