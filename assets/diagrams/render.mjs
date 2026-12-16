// node assets/diagrams/render.mjs [architecture|how-it-works|store-buttons ...]
// Optional CHROME_PATH selects a local Chromium or Edge executable.
import { renderLocalFigures } from '../chromium.mjs';

const sources = ['architecture', 'how-it-works', 'store-buttons'];
const requested = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : sources;
for (const name of requested) {
  if (!sources.includes(name)) throw new Error('Unknown figure ' + name + '. Choose ' + sources.join(', '));
}

function* jobs() {
  for (const source of requested) {
    for (const store of source === 'store-buttons' ? ['chrome', 'edge'] : [null]) {
      for (const lang of ['zh', 'en']) for (const theme of ['light', 'dark']) {
        const url = new URL((store ? 'store-button' : source) + '.html', import.meta.url);
        url.search = new URLSearchParams({ lang, theme, ...(store && { store }) });
        const name = [store ? 'store-' + store : source, lang, theme].join('-') + '.png';
        yield { name, url: url.href, scale: 2 };
      }
    }
  }
}

await renderLocalFigures(import.meta.url, jobs());
