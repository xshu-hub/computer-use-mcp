// Local artwork only. Both the HTML previews and the renderer use this layout.
(() => {
  const params = new URLSearchParams(location.search);
  const lang = params.get('lang') === 'en' ? 'en' : 'zh-CN';
  const store = params.get('store') === 'edge' ? 'edge' : 'chrome';
  const root = document.documentElement;
  root.lang = lang;
  root.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light';

  const glyphs = {
    terminal: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM6 9l3 3-3 3m6 0h5',
    tab: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM2 10h9l2-3h6l2 3M6 7h2',
    browser: 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM2 9h20M5 6.5h.1m3 0h.1M7 13h10m-10 3h6',
    desktop: 'M4 3h16q2 0 2 2v11q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM12 18v3m-4 0h8M2 14h20',
    server: 'M4 3h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1V4q0-1 1-1Zm0 11h16q1 0 1 1v5q0 1-1 1H4q-1 0-1-1v-5q0-1 1-1ZM7 6.5h.1M7 17.5h.1M12 6.5h5m-5 11h5',
    fork: 'M2 12h5q3 0 3-3V8q0-3 3-3h8m-3-3 3 3-3 3M7 12q3 0 3 3v1q0 3 3 3h8m-3-3 3 3-3 3',
    collection: 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z',
    sliders: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M8 4h4v4H8ZM14 10h4v4h-4ZM6 16h4v4H6Z',
    arrow: 'M3 12h17m-6-6 6 6-6 6',
    parcel: 'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5v4',
    check: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM7.5 12l3 3 6-6',
    clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l3 2',
    keyboard: 'M3 5h18q2 0 2 2v10q0 2-2 2H3q-2 0-2-2V7q0-2 2-2ZM5 9h.2m3.2 0h.2m3.2 0h.2m3.2 0h.2m3.2 0h.2M5 12h.2m3.2 0h.2m3.2 0h.2m3.2 0h.2m3.2 0h.2M8 15.5h8',
    sheet: 'M4 3h16q1 0 1 1v16q0 1-1 1H4q-1 0-1-1V4q0-1 1-1ZM3 9h18M3 15h18M9 9v12',
  };
  for (const node of document.querySelectorAll('[data-store]')) {
    if (node.dataset.store !== store) node.remove();
  }
  if (lang === 'en') {
    for (const node of document.querySelectorAll('[data-en]')) node.textContent = node.dataset.en;
  }
  const ns = 'http://www.w3.org/2000/svg';
  for (const icon of document.querySelectorAll('[data-icon]')) {
    const path = glyphs[icon.dataset.icon];
    if (!path) throw new Error('Unknown icon ' + icon.dataset.icon);
    const svg = document.createElementNS(ns, 'svg');
    const line = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    line.setAttribute('d', path);
    svg.append(line);
    icon.append(svg);
  }

  // Validate the actual language, fonts and icon sizes before capturing pixels.
  window.figureReady = (async () => {
    await Promise.all([document.fonts.ready, ...[...document.images].map(image => image.decode())]);
    const figure = document.querySelector('.figure');
    const problems = new Set();
    function inspect(element) {
      const label = element.className || element.textContent.trim().slice(0, 24);
      if (element.clientWidth && (element.scrollWidth > element.clientWidth + 1 ||
          element.scrollHeight > element.clientHeight + 1)) {
        problems.add('Overflow in ' + label + ' (needs ' + element.scrollWidth + 'x' + element.scrollHeight +
          ', has ' + element.clientWidth + 'x' + element.clientHeight + ')');
      }
      const parent = element.getBoundingClientRect();
      const boxes = [];
      for (const child of element.children) {
        const rect = child.getBoundingClientRect();
        if (rect.left < parent.left - 1 || rect.top < parent.top - 1 ||
            rect.right > parent.right + 1 || rect.bottom > parent.bottom + 1) {
          problems.add('Child outside ' + label);
        }
        if (boxes.some(box => Math.min(rect.right, box.right) - Math.max(rect.left, box.left) > 1 &&
            Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top) > 1)) {
          problems.add('Overlapping children in ' + label);
        }
        boxes.push(rect);
        if (child instanceof HTMLElement) inspect(child);
      }
    }
    inspect(figure);
    return { width: figure.offsetWidth, height: figure.offsetHeight, problems: [...problems] };
  })();
})();
