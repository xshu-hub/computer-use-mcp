// Render the six project illustrations and app icon with a private, temporary browser profile.
// node assets/market/render.mjs [1 2 3 4 5 6 icon]
import { renderLocalFigures } from '../chromium.mjs';

const all = ['1', '2', '3', '4', '5', '6', 'icon'];
const targets = process.argv.length > 2 ? [...new Set(process.argv.slice(2))] : all;
if (!targets.every(id => all.includes(id))) throw new Error('Choose a slide from 1 to 6, or icon.');

const jobs = targets.map(id => {
  const icon = id === 'icon';
  const url = new URL(icon ? 'icon.html' : 'market.html', import.meta.url);
  if (!icon) url.searchParams.set('slide', id);
  return {
    name: icon ? 'icon-180.png' : `market-${id}.png`, url: url.href,
    width: icon ? 180 : 1500, height: icon ? 180 : 1000,
  };
});
if (targets.includes('icon')) {
  const url = new URL('icon.html', import.meta.url).href;
  jobs.push({ name: '../logo.png', url, width: 1024, height: 1024 });
  for (const size of [16, 32, 48, 128]) {
    jobs.push({ name: '../../extension/icons/icon-' + size + '.png', url, width: size, height: size });
  }
}
await renderLocalFigures(import.meta.url, jobs);
