import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

export async function withSite(run) {
  const barriers = new Map();
  const visits = new Map();
  const submissions = new Map();
  const server = createServer((request, response) => {
    const [, route, id = '', marker = ''] = new URL(request.url, 'http://localhost').pathname.split('/');
    if (!/^[\w-]+$/.test(id)) return response.writeHead(404).end();
    response.setHeader('Cache-Control', 'no-store');
    const send = () => {
      if (response.destroyed) return;
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (route === 'barrier' || route === 'login') response.setHeader('Set-Cookie', 'workspace=' + marker + '; Path=/');
      response.end(`<!doctype html><title>Task ${marker || id}</title>
        <h1>Marker ${marker || id}</h1><p>Received ${request.headers.cookie ?? 'no-cookie'}</p>
        <label>Test entry<input id="entry"></label>
        <button onclick="this.disabled=true;document.querySelector('h2').textContent='Saved '+document.querySelector('input').value+' '+document.cookie;fetch('/submit/${id}/${marker}',{method:'POST'})">Commit</button>
        <h2>Waiting</h2><a href="/download/${id}/${marker}">Download fixture</a>`);
    };
    const key = id + '/' + marker;
    if (route === 'submit' && request.method === 'POST') {
      submissions.set(key, (submissions.get(key) ?? 0) + 1);
      return response.writeHead(204).end();
    }
    if (route === 'download') return response.writeHead(200, { 'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="fixture.txt"' }).end(key);
    visits.set(key, (visits.get(key) ?? 0) + 1);
    if (route === 'barrier') {
      const group = barriers.get(id);
      if (!group || !group.names.has(marker)) return response.writeHead(404).end();
      if (!group.arrivals.has(marker) && !group.released) {
        group.arrivals.add(marker);
        group.waiting.set(marker, send);
        response.once('close', () => group.waiting.delete(marker));
        group.peak = Math.max(group.peak, group.waiting.size);
        if (group.waiting.size === group.names.size) group.release();
        return;
      }
    }
    send();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const barrier = (names, timeout = 15000) => {
    assert.equal(new Set(names).size, names.length);
    const id = randomUUID();
    const group = {
      id, names: new Set(names), waiting: new Map(), arrivals: new Set(), peak: 0, timeout: false, released: false,
      url: name => url + '/barrier/' + id + '/' + name,
      release() {
        group.released = true;
        clearTimeout(timer);
        for (const send of group.waiting.values()) send();
        group.waiting.clear();
      },
      measure() {
        return { tasks: names.length, distinct: group.arrivals.size, peak: group.peak, timeout: group.timeout,
          pending: group.waiting.size };
      },
    };
    const timer = setTimeout(() => { group.timeout = true; group.release(); }, timeout);
    barriers.set(id, group);
    return group;
  };
  try { return await run({ url, barrier, visits, submissions }); }
  finally {
    for (const group of barriers.values()) group.release();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
