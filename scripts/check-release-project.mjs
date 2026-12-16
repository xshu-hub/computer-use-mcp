// Release-only preflight. Ordinary builds and tests stay offline.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { assertUpdateProject, DEFAULT_PACKAGE_NAME, OFFICIAL_REGISTRY } from '../mcp/npm-update.mjs';

export async function checkReleaseProject(fetchImpl = fetch) {
  const local = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assertUpdateProject(local, DEFAULT_PACKAGE_NAME);
  const response = await fetchImpl(OFFICIAL_REGISTRY + '/' + encodeURIComponent(local.name) + '/latest', {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  // npm still checks publishing rights, including first publication.
  if (response.status === 404) return;
  if (!response.ok) throw Error('Could not check the npm project before publication (HTTP ' + response.status + ')');
  assertUpdateProject(await response.json(), local.name);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkReleaseProject();
}
