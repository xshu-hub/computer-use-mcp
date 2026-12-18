import assert from 'node:assert/strict';
import { checkReleaseProject } from '../scripts/check-release-project.mjs';

const manifest = { name: '@xshu/computer-use-mcp', repository: { url: 'git+https://github.com/xshu-hub/computer-use-mcp.git' } };
for (const bad of [{ repository: 'https://github.com/other/computer-use-mcp' }, { repository: null },
  { name: 'computer-use-mcp' }, { repository: manifest.repository.url + '/other' }]) {
  await assert.rejects(checkReleaseProject(async () => Response.json({ ...manifest, ...bad })), /Release identity/);
}
await checkReleaseProject(async (url, options) => {
  assert.equal(url, 'https://registry.npmjs.org/%40xshu%2Fcomputer-use-mcp/latest');
  assert.equal(options.redirect, 'error');
  return Response.json(manifest);
});
await checkReleaseProject(async () => new Response(null, { status: 404 }));
await assert.rejects(checkReleaseProject(async () => new Response(null, { status: 503 })), /HTTP 503/);
console.log('PASS release identity');
