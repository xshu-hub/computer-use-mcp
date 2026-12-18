// Release-only preflight. Ordinary builds and tests stay offline.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const DEFAULT_PACKAGE_NAME = '@xshu/computer-use-mcp';
const OFFICIAL_REGISTRY = 'https://registry.npmjs.org';
const REPOSITORY = 'https://github.com/xshu-hub/computer-use-mcp';

function assertReleaseProject(manifest) {
  const repository = typeof manifest?.repository === 'string' ? manifest.repository : manifest?.repository?.url;
  const address = typeof repository === 'string'
    ? repository.trim().toLowerCase().replace(/^git\+/, '').replace(/\/$/, '').replace(/\.git$/, '') : '';
  if (manifest?.name !== DEFAULT_PACKAGE_NAME || address !== REPOSITORY) {
    throw Error('Release identity must match ' + DEFAULT_PACKAGE_NAME + ' at ' + REPOSITORY);
  }
}

export async function checkReleaseProject(fetchImpl = fetch) {
  const local = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assertReleaseProject(local);
  const response = await fetchImpl(OFFICIAL_REGISTRY + '/' + encodeURIComponent(local.name) + '/latest', {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  // npm still checks publishing rights, including first publication.
  if (response.status === 404) return;
  if (!response.ok) throw Error('Could not check the npm project before publication (HTTP ' + response.status + ')');
  assertReleaseProject(await response.json());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkReleaseProject();
}
