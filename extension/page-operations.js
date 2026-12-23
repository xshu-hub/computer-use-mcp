// Local, reviewed page operations shared by the Chromium companion and the store extension.
// Arguments travel separately as data. The extension never receives executable page source.
{
// Only explicit whole-document scrolls animate. Hit testing and wheel events
// must keep their original timing, location and dispatch count.
async function scrollPage(x, y) {
  const root = document.scrollingElement;
  if (!root || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches ||
      Math.max(Math.abs(x), Math.abs(y)) < 48 || getComputedStyle(root).scrollSnapType !== 'none') {
    scrollBy({ left: x, top: y, behavior: 'instant' });
    return;
  }
  const startX = scrollX, startY = scrollY, start = performance.now();
  let lastX = startX, lastY = startY;
  return new Promise(resolve => {
    let frame, timer;
    const finish = interrupted => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      window.removeEventListener('wheel', finish, true);
      window.removeEventListener('touchstart', finish, true);
      // Suppress the center-wheel fallback if a user took over before frame 1.
      resolve(interrupted ? 'interrupted' : undefined);
    };
    const tick = () => {
      // Don't pull a user (or a scroll handler) back to a position they left.
      if (scrollX !== lastX || scrollY !== lastY) return finish(true);
      const t = Math.min(1, (performance.now() - start) / 90);
      const progress = t * t * (3 - 2 * t);
      scrollTo({ left: startX + x * progress, top: startY + y * progress, behavior: 'instant' });
      lastX = scrollX; lastY = scrollY;
      if (t === 1) finish();
      else frame = requestAnimationFrame(tick);
    };
    window.addEventListener('wheel', finish, { capture: true, passive: true });
    window.addEventListener('touchstart', finish, { capture: true, passive: true });
    frame = requestAnimationFrame(tick);
    // A tab can stop painting mid-scroll. Never depend on a final frame.
    timer = setTimeout(() => { cancelAnimationFrame(frame); tick(); }, 110);
  });
}

// Also serialized into the Chromium and BiDi page functions. Keep this
// function self-contained so neither channel can accidentally return secrets.
function readSafeValue(element) {
  if (!element) return '';
  const type = String(element.type ?? '').toLowerCase();
  const autocomplete = String(element.getAttribute?.('autocomplete') ?? element.autocomplete ?? '').toLowerCase().split(/\s+/);
  const sensitive = type === 'password' || autocomplete.some(item => /^(?:current-password|new-password|one-time-code|cc-number|cc-csc)$/.test(item));
  if (sensitive) return '[redacted; length=' + String(element.value ?? '').length + ']';
  if (element.tagName === 'SELECT') return [...element.selectedOptions].map(option => option.text.trim()).join(', ');
  if (type === 'checkbox' || type === 'radio') return element.checked ? 'checked' : 'unchecked';
  if (type === 'file') return [...element.files].map(file => file.name).join(', ');
  return 'value' in element && typeof element.value === 'string' ? element.value : (element.innerText ?? element.textContent ?? '');
}

const QUIET_SCRIPT = `new Promise(resolve => {
  let timer, deadline;
  const done = quiet => { observer.disconnect(); clearTimeout(timer); clearTimeout(deadline); resolve(quiet); };
  const check = () => {
    // Pending validation may not have started a request yet. Removing busy
    // is itself a mutation and starts a new quiet window.
    for (const busy of document.querySelectorAll('[aria-busy="true"]')) {
      if (busy.getClientRects().length) return;
    }
    done(true);
  };
  const observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(check, 100); });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  timer = setTimeout(check, 100); deadline = setTimeout(() => done(false), 1000);
})`;

const EDIT_KIND = `function () {
  if (this.matches(':disabled') || this.getAttribute('aria-disabled') === 'true') return 'disabled';
  const tag = this.tagName;
  if (tag === 'SELECT') return 'select';
  if (tag === 'TEXTAREA') return this.readOnly ? 'readonly' : 'text';
  if (tag === 'INPUT') {
    const type = (this.type || 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'file') return 'file';
    if (['button', 'submit', 'reset', 'image', 'hidden'].includes(type)) return 'other';
    if (this.readOnly) return 'readonly';
    if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(type)) return 'value';
    return 'text';
  }
  if (this.getAttribute('aria-readonly') === 'true') return 'readonly';
  return this.isContentEditable ? 'editable' : 'other';
}`;

const DISABLED = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  return Boolean(element?.closest(':disabled, [aria-disabled="true"]'));
}`;

const OPTION_PICK = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  const option = element?.closest('option'), select = option?.closest('select');
  if (!option || !select || select.multiple || select.size > 1) return null;
  if (option.disabled || option.closest('optgroup')?.disabled || select.matches(':disabled')) return { disabled: option.text.trim() };
  if (select.selectedIndex !== option.index) {
    select.selectedIndex = option.index;
    select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { chose: option.text.trim() };
}`;

const LABEL_CONTROL = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  if (!element || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.isContentEditable) return null;
  return element.closest('label')?.control ?? null;
}`;

const SELECT_ALL = `function () {
  if (typeof this.select === 'function') { this.select(); return; }
  const range = document.createRange(); range.selectNodeContents(this);
  const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
}`;

const SELECT_OPTION = `function (wanted) {
  const options = [...this.options];
  const off = option => option.disabled || (option.parentElement?.tagName === 'OPTGROUP' && option.parentElement.disabled);
  const listed = () => options.slice(0, 40).map(o => o.text.trim() + (off(o) ? ' (disabled)' : ''));
  const names = this.multiple ? wanted.split(/\\r?\\n|\\|/).map(name => name.trim()).filter(Boolean) : [wanted];
  const find = name => options.find(o => o.value === name) || options.find(o => o.text.trim() === name) || options.find(o => o.text.trim().toLowerCase() === name.toLowerCase());
  const picked = names.map(find);
  if ((!this.multiple && !picked.length) || picked.some(option => !option)) return { ok: false, options: listed() };
  if (picked.some(off)) return { ok: false, disabled: picked.filter(off).map(o => o.text.trim()), options: listed() };
  if (this.multiple) for (const option of options) option.selected = picked.includes(option);
  else this.value = picked[0].value;
  this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}`;

const ACCEPTS = `function (value) {
  if (this.tagName !== 'INPUT' || value === '' || !['number', 'date', 'time', 'datetime-local', 'month', 'week', 'color'].includes(this.type)) return true;
  const probe = document.createElement('input'); probe.type = this.type; probe.value = value;
  return probe.value.toLowerCase() === value.toLowerCase();
}`;

const SET_VALUE = `function (value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(this, value);
  this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true }));
  return this.value;
}`;

const READ_VALUE = `function () { return (${readSafeValue.toString()})(this); }`;

const ON_TARGET = `function (other) {
  const up = node => node.parentNode ?? node.host;
  // Chromium can hit ::before/::after directly. Its CSSPseudoElement has no
  // parentNode. Only accept paint owned by the target or one of its children.
  // A pseudo-element on a surrounding panel can cover the whole control.
  if (typeof CSSPseudoElement === 'function' && other instanceof CSSPseudoElement) {
    const target = this.nodeType === 3 ? this.parentElement : this;
    for (let node = other.element; node; node = up(node)) if (node === target) return true;
    return false;
  }
  for (let node = other; node; node = up(node)) if (node === this) return true;
  for (let node = this; node; node = up(node)) if (node === other) return true;
  return false;
}`;

const ELEMENT_FACTS = `function () {
  const element = this.nodeType === 1 ? this : this.parentElement;
  const r = element.getBoundingClientRect();
  const text = String((this.nodeType === 1 ? this.innerText : this.textContent) ?? '').trim();
  return { tag: element.tagName.toLowerCase(), ...(this.nodeType === 3 ? { node: 'text' } : {}), type: element.type || undefined, href: element.href || undefined, placeholder: element.placeholder || undefined,
    value: 'value' in element ? String((${readSafeValue.toString()})(element)).slice(0, 500) : undefined, checked: typeof element.checked === 'boolean' ? element.checked : undefined,
    disabled: element.disabled === true || undefined, text: text.slice(0, 4000) || undefined, ...(text.length > 4000 ? { textLength: text.length } : {}),
    viewportBox: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    inViewport: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth };
}`;

const DEEP_FOCUS = `(() => {
  for (let element = document.activeElement; ;) {
    let inner = element?.shadowRoot?.activeElement;
    if (!inner && element?.tagName === 'IFRAME') try { inner = element.contentDocument?.activeElement; } catch { }
    if (!inner || inner === element) return element;
    element = inner;
  }
})()`;

const FOCUSED_FIELD = `(() => {
  const element = ${DEEP_FOCUS};
  if (!element || element.tagName === 'BODY' || !(element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName))) return 'none';
  return element.disabled || element.readOnly ? 'locked' : 'editable';
})()`;

const FOCUSED_VALUE = `(() => { const element = ${DEEP_FOCUS}; return (${readSafeValue.toString()})(element); })()`;

const SCROLL_POSITION = `function () {
  for (let node = this.nodeType === 1 ? this : this.parentElement; node && node !== document.documentElement && node !== document.body; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/auto|scroll|overlay/.test(style.overflowY + style.overflowX) && (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)) return [node.scrollLeft, node.scrollTop];
  }
  return null;
}`;

const INDICATOR_SCRIPT = '(' + function () {
  if (window.top !== window || globalThis.__wcuStatus) return;
  // Compact version of the project mark, legible at 16px and self-contained
  // in both the isolated browser world and the unpacked extension.
  const BADGE = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><title>Computer Use MCP</title>' +
    '<rect width="64" height="64" rx="14" fill="#bce2ff"/>' +
    '<path d="M50 18v4H26l-5 5v10l5 5h24v4l-6 6H22L10 40V24l12-12h22Z" fill="#0b2e62"/>' +
    '<rect x="42" y="26" width="12" height="12" rx="1.5" fill="#008fed"/></svg>');
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true'); host.setAttribute('data-wcu-browser-status', '');
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important;user-select:none!important;contain:strict!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `<style>
    .layer{position:absolute;inset:0;overflow:hidden;pointer-events:none;forced-color-adjust:none}
    .layer.capture{opacity:0}
    .layer>div{position:absolute;left:0;top:0;opacity:0;box-sizing:border-box}
    .pointer{transform:translate(var(--x),var(--y))}
    .pointer.on{opacity:1;transition:transform var(--travel,0ms) cubic-bezier(.25,.08,.2,1)}
    .pointer svg{display:block;margin:-2px 0 0 -2px;filter:drop-shadow(0 1px 1px #0f172a40)}
    .target{border:2px solid #168cf5;border-radius:10px;box-shadow:0 0 0 1px #ffffffcc,0 0 0 5px #199aff23}
    .target.input{border-color:#00afbf;box-shadow:0 0 0 1px #ffffffcc,0 0 0 5px #00c8cd24}
    .target.input::after{content:'';position:absolute;bottom:-2px;left:16%;right:16%;height:3px;border-radius:2px;
      background:linear-gradient(90deg,transparent,#1176f0,#21e2db,transparent)}
    .ring{margin:-15px;width:30px;height:30px;border-radius:50%;border:2px solid #149af7;
      background:#48ceff25;box-shadow:0 0 0 1px #fff9,0 0 0 5px #119dff20}
    .scroll{margin:-13px;width:26px;height:26px;border-radius:50%;background:#0766afee;
      box-shadow:0 0 0 1.5px #fffe,0 2px 6px #00438330}
    .scroll svg{display:block}
    @media (prefers-reduced-motion:reduce){.pointer.on{transition:none}}
  </style>
  <div class="layer">
    <div class="target"></div><div class="ring"></div>
    <div class="scroll"><svg width="26" height="26" viewBox="0 0 26 26" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="m8 8 5 4 5-4" stroke="#7aeee9"/><path d="m8 13 5 4 5-4"/>
    </svg></div>
    <div class="pointer"><svg width="18" height="23" viewBox="0 0 18 23">
      <path d="M2 2 15 12.6Q15.8 13.3 14.7 13.4L9.8 13.6 12.3 19Q12.6 19.7 11.9 20L10.1 20.8Q9.4 21.1 9.1 20.4L6.6 15 3 18.5Q2.2 19.3 2.2 18.1Z"
        fill="#172032" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/>
    </svg></div>
  </div>`;
  const layer = shadow.querySelector('.layer'), pointer = shadow.querySelector('.pointer');
  const target = shadow.querySelector('.target'), ring = shadow.querySelector('.ring'), scroll = shadow.querySelector('.scroll');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // Only animate isolated overlay nodes. Never queue actions, move focus, or wait for a frame.
  const effects = [];
  const clear = () => { for (const effect of effects) effect.cancel(); effects.length = 0; };
  const play = (element, frames, timing) => effects.push(element.animate(frames, timing));
  const place = (element, x, y) => { element.style.left = `${Math.round(x)}px`; element.style.top = `${Math.round(y)}px`; };
  function feedback(point) {
    clear();
    const { kind } = point, input = kind === 'input';
    let { x, y, box } = point;
    if (point.focused) {
      let field = document.activeElement;
      while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
      if (!field || !(field.matches('input,textarea,select') || field.isContentEditable)) return pointer.classList.remove('on');
      box = field.getBoundingClientRect();
      if (!box.width || !box.height || box.right <= 0 || box.bottom <= 0 || box.left >= innerWidth || box.top >= innerHeight) return pointer.classList.remove('on');
      x = Math.min(innerWidth - 20, box.right - 10);
      y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2;
    }
    const distance = pointer.classList.contains('on') ? Math.hypot(x - parseFloat(pointer.style.getPropertyValue('--x')), y - parseFloat(pointer.style.getPropertyValue('--y'))) : 0;
    const travel = reduced.matches || distance < 3 || point.page ? 0 : Math.min(220, Math.round(60 + 5 * Math.sqrt(distance)));
    if (point.page) pointer.classList.remove('on');
    else {
      pointer.style.setProperty('--travel', `${travel}ms`);
      pointer.style.setProperty('--x', `${Math.round(x)}px`); pointer.style.setProperty('--y', `${Math.round(y)}px`);
      pointer.classList.add('on');
      play(pointer, [{ opacity: 1 }, { opacity: .48 }], {
        delay: 1100, duration: reduced.matches ? 0 : 360, fill: 'forwards' });
    }
    if (kind === 'scroll') {
      const { deltaX = 0, deltaY = 0 } = point;
      if (!deltaX && !deltaY) return;
      const horizontal = Math.abs(deltaX) > Math.abs(deltaY);
      const angle = horizontal ? (deltaX < 0 ? 90 : -90) : (deltaY < 0 ? 180 : 0);
      const clamp = (n, max) => Math.max(24, Math.min(max - 24, n));
      const sx = point.page ? (horizontal ? innerWidth / 2 : innerWidth - 32) : x + (x + 60 < innerWidth ? 34 : -34);
      const sy = point.page ? (horizontal ? innerHeight - 32 : innerHeight / 2) : y;
      place(scroll, clamp(sx, innerWidth), clamp(sy, innerHeight));
      scroll.style.transform = `rotate(${angle}deg)`;
      play(scroll, { opacity: [.94, .94, 0] }, 560);
      if (!reduced.matches) play(scroll.firstElementChild, { transform: ['translateY(-3px)', 'translateY(3px)'] }, { duration: 420, easing: 'ease-out', fill: 'forwards' });
      return;
    }
    if (box && box.width > 0 && box.height > 0 && box.width * box.height < innerWidth * innerHeight * .6) {
      place(target, box.x - 4, box.y - 4);
      target.style.width = `${box.width + 8}px`; target.style.height = `${box.height + 8}px`;
      target.classList.toggle('input', input);
      play(target, { opacity: [0, .94, .94, 0], offset: [0, .1, .62, 1] }, input ? 1050 : 660);
    }
    if (point.click) {
      place(ring, x, y);
      play(ring, { opacity: [.96, 0], ...(!reduced.matches && { transform: ['scale(.44)', 'scale(1.32)'] }) },
        { delay: travel, duration: 400, easing: 'ease-out' });
    }
  }
  // The tab icon: the page's own icon links point at the badge while automation works
  // and get their addresses back afterwards. A link added for a page without
  // one is turned into a touch icon before it goes, so Chrome drops the badge.
  let saved = null;
  const badge = on => {
    if (on && !saved && document.head) {
      const links = [...document.querySelectorAll('link[rel~="icon"]')];
      saved = links.length ? links.map(link => ({ link, href: link.getAttribute('href') })) : [{ link: document.createElement('link'), created: true }];
      for (const item of saved) { if (item.created) { item.link.rel = 'icon'; document.head.append(item.link); } item.link.href = BADGE; }
    } else if (!on && saved) {
      for (const item of saved) {
        if (item.created) { item.link.rel = 'apple-touch-icon'; setTimeout(() => item.link.remove(), 0); }
        else if (item.link.getAttribute('href') === BADGE) item.href === null ? item.link.removeAttribute('href') : item.link.setAttribute('href', item.href);
      }
      saved = null;
    }
  };
  function createEdge() {
    const frame = document.createElement('section');
    frame.innerHTML = `<style>
      section{pointer-events:none;--a:var(--day);--b:#239c91}
      @media(prefers-color-scheme:dark){section{--a:var(--night);--b:#5bd6c6}}
      .edge{position:absolute;inset:0;opacity:0;pointer-events:none;box-shadow:inset 0 0 18px color-mix(in srgb,var(--a) 37%,transparent),
        inset 0 -2px 12px color-mix(in srgb,var(--b) 38%,transparent)}
      .edge::before{content:'';position:absolute;inset:0;padding:2px;background:linear-gradient(124deg,var(--a),var(--b) 55%,var(--a));
        mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask-composite:exclude}
      [data-state=working] .edge{opacity:.48}[data-state=settling] .edge{opacity:.24}
      @media(prefers-reduced-motion:no-preference){.edge{transition:opacity .32s} @keyframes arrive{from{opacity:.9}}
        .engaged .edge{animation:arrive .85s ease-out}}
    </style><div class="edge"></div>`;
    layer.prepend(frame);
    const accents = [['#2369ae','#8dc7ff'],['#117d7c','#65daca'],['#575bb5','#b1b5ff'],['#167798','#79ceef'],['#337b60','#88d9ae'],['#7358a6','#ccb2ff']];
    function update(next, config) {
      const [day, night] = accents[config.accent] ?? accents[0];
      frame.style.setProperty('--day', day); frame.style.setProperty('--night', night);
      frame.dataset.state = next;
      // Keep one entrance across consecutive actions separated by short waits.
      if (next !== 'settling') frame.classList.toggle('engaged', next === 'working');
    }
    return { frame, update };
  }
  let state = 'idle', keepIcon = false, dedicated, display, disposed = false;
  // Captures never reset visual feedback or replay an action.
  globalThis.__wcuStatus = (next, point, options) => {
    if (next === 'capture' || next === 'captured') { layer.classList.toggle('capture', next === 'capture'); return; }
    if (next === 'dispose') {
      clear(); pointer.classList.remove('on'); badge(false); state = 'idle'; keepIcon = false;
      display?.frame.remove(); display = dedicated = undefined; disposed = true; layer.classList.remove('capture'); host.remove(); return;
    }
    disposed = false;
    state = next;
    if (!host.isConnected && document.documentElement) document.documentElement.append(host);
    dedicated = options?.dedicated && typeof options.dedicated === 'object' ? options.dedicated : undefined;
    if (dedicated) {
      display ??= createEdge();
      display.update(state, dedicated);
    } else if (display) { display.frame.remove(); display = undefined; }
    keepIcon = Boolean(dedicated) || options?.keepIcon === true;
    badge(!keepIcon && state === 'working');
    if (state !== 'working') { clear(); pointer.classList.remove('on'); }
    else if (point) feedback(point);
  };
  globalThis.__wcuIndicator = () => ({ state, pointer: pointer.classList.contains('on'), x: parseFloat(pointer.style.getPropertyValue('--x')), y: parseFloat(pointer.style.getPropertyValue('--y')),
    badge: Boolean(saved), capture: layer.classList.contains('capture') });
  globalThis.__wcuStatus('idle');
  document.addEventListener('DOMContentLoaded', () => { if (!disposed) globalThis.__wcuStatus(state, null, { keepIcon, dedicated }); }, { once: true });
}.toString() + ')();';

const expressions = Object.freeze({
  quiet: QUIET_SCRIPT, focusedField: FOCUSED_FIELD, focusedValue: FOCUSED_VALUE, location: 'location.href',
  offset: '[scrollX, scrollY]', viewport: '({width:innerWidth,height:innerHeight})', pixelRatio: 'devicePixelRatio',
  focusedFrame: "document.hasFocus()&&!['IFRAME','FRAME'].includes(document.activeElement?.tagName)"
});
const functions = Object.freeze({
  editKind: EDIT_KIND, disabled: DISABLED, pickOption: OPTION_PICK, labelControl: LABEL_CONTROL, selectAll: SELECT_ALL,
  selectOption: SELECT_OPTION, accepts: ACCEPTS, setValue: SET_VALUE, readValue: READ_VALUE, onTarget: ON_TARGET,
  elementFacts: ELEMENT_FACTS, scrollPosition: SCROLL_POSITION, isConnected: 'function () { return this.isConnected; }',
  label: 'function () { return String(this.innerText ?? this.textContent ?? "").slice(0, 200); }',
  selectParent: 'function () { return (this.nodeType === 1 ? this : this.parentElement).closest("select"); }',
  type: 'function () { return this.type; }', checked: 'function () { return this.checked; }'
});
const containsText = `function (query) {
  const safe = ${readSafeValue.toString()};
  const values = [document.body?.innerText || ''];
  for (const element of document.querySelectorAll('input,textarea,select')) {
    if (element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden') values.push(safe(element));
  }
  return values.join(' ').replace(/\\s+/g, '').toLowerCase().includes(query);
}`;

// Static MV3 workflow replay helpers (no dynamic JS crosses native messaging).
// Sensitivity and click-risk classification run inside the extension so raw
// page labels or button prose are never echoed back to untrusted callers.
const workflowResolveCount = `function (selector) {
  if (typeof selector !== 'string' || !selector || selector.length > 300) return -1;
  if (selector.startsWith('text=')) {
    const want = selector.slice(5).replace(/\\s+/g, ' ').trim();
    if (!want) return 0;
    const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"]'));
    let count = 0;
    for (const el of nodes) {
      const t = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      if (t === want) count++;
    }
    return count;
  }
  try { return document.querySelectorAll(selector).length; } catch { return -1; }
}`;

const workflowResolveNode = `function (selector) {
  if (typeof selector !== 'string' || !selector || selector.length > 300) return null;
  if (selector.startsWith('text=')) {
    const want = selector.slice(5).replace(/\\s+/g, ' ').trim();
    if (!want) return null;
    const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="link"], label, input[type="submit"], input[type="button"]'));
    const matches = [];
    for (const el of nodes) {
      const t = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
      if (t === want) matches.push(el);
    }
    return matches.length === 1 ? matches[0] : null;
  }
  try {
    const list = document.querySelectorAll(selector);
    return list.length === 1 ? list[0] : null;
  } catch { return null; }
}`;

const workflowInspectInput = `function () {
  if (!this || this.nodeType !== 1) return { sensitive: true, reason: 'unverified_input' };
  const SENSITIVE_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥/i;
  const attr = (k) => String(this.getAttribute(k) || '').trim();
  const type = String((typeof this.type === 'string' && this.type) || attr('type') || '').toLowerCase().trim();
  if (type === 'password' || type === 'hidden') return { sensitive: true, reason: 'live_sensitive_field' };
  const ac = attr('autocomplete').toLowerCase().split(/\\s+/).filter(Boolean);
  if (ac.some(tok => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))) {
    return { sensitive: true, reason: 'live_sensitive_field' };
  }
  const parts = [attr('name'), attr('id'), attr('aria-label'), attr('placeholder')];
  if (this.labels && this.labels.length) {
    for (const lbl of Array.from(this.labels).slice(0, 4)) parts.push(String(lbl.innerText || lbl.textContent || '').trim());
  }
  const labelledBy = attr('aria-labelledby');
  if (labelledBy) {
    for (const refId of labelledBy.split(/\\s+/).slice(0, 4)) {
      const refEl = refId ? document.getElementById(refId) : null;
      if (refEl) parts.push(String(refEl.innerText || refEl.textContent || '').trim());
    }
  }
  const closestLabel = this.closest ? this.closest('label') : null;
  if (closestLabel) parts.push(String(closestLabel.innerText || closestLabel.textContent || '').trim());
  if (SENSITIVE_RE.test(parts.filter(Boolean).join(' '))) {
    return { sensitive: true, reason: 'live_sensitive_field' };
  }
  return { sensitive: false };
}`;

const workflowInspectClick = `function () {
  if (!this || this.nodeType !== 1 || !this.isConnected) return { risky: true, reason: 'unverified_click_target' };
  const RISKY_RE = /\\b(?:submit|pay|payment|order|buy|purchase|checkout|send|delete|remove|transfer|confirm|publish)\\b|提交|下单|支付|付款|发送|删除|确认|购买|转账|发布/i;
  const tag = String(this.tagName || '').toLowerCase();
  if (!tag) return { risky: true, reason: 'unverified_click_target' };
  const attrType = String(this.getAttribute('type') || '').toLowerCase().trim();
  const propType = typeof this.type === 'string' ? this.type.toLowerCase().trim() : '';
  const type = propType || attrType;
  const role = String(this.getAttribute('role') || '').toLowerCase().trim();
  const name = String(this.getAttribute('name') || '').trim();
  const id = String(this.getAttribute('id') || '').trim();
  const ariaLabel = String(this.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
  const text = String(this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim();
  const inForm = Boolean(this.form || (typeof this.closest === 'function' && this.closest('form')));
  if (type === 'submit' || (tag === 'button' && !type && inForm)) {
    return { risky: true, reason: 'submit_button' };
  }
  if (RISKY_RE.test([text, ariaLabel, name, id].filter(Boolean).join(' '))) {
    return { risky: true, reason: 'sensitive_action_label' };
  }
  const isButton = tag === 'button' || (tag === 'input' && (type === 'button' || type === 'submit' || type === 'image')) || role === 'button';
  if (isButton && !text && !ariaLabel) {
    return { risky: true, reason: 'unlabeled_button_click' };
  }
  return { risky: false };
}`;

const workflowSetValue = `function (value) {
  if (!this || this.nodeType !== 1 || !this.isConnected) return { ok: false, reason: 'target_missing' };
  if ((typeof this.matches === 'function' && this.matches(':disabled'))
    || this.getAttribute('aria-disabled') === 'true'
    || (typeof this.closest === 'function' && Boolean(this.closest(':disabled, [aria-disabled="true"]')))) {
    return { ok: false, reason: 'control_disabled' };
  }
  const tag = String(this.tagName || '').toUpperCase();
  if (tag === 'INPUT') {
    const type = String(this.type || this.getAttribute('type') || 'text').toLowerCase();
    if (type === 'password' || type === 'hidden') return { ok: false, reason: 'sensitive_input' };
    if (['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image'].includes(type)) {
      return { ok: false, reason: 'unsupported_control' };
    }
    if (this.readOnly === true || this.getAttribute('aria-readonly') === 'true') {
      return { ok: false, reason: 'control_readonly' };
    }
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (!desc || typeof desc.set !== 'function') return { ok: false, reason: 'setter_unavailable' };
    desc.set.call(this, value);
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    if (this.value !== value) return { ok: false, reason: 'value_rejected' };
    return { ok: true };
  }
  if (tag === 'TEXTAREA') {
    if (this.readOnly === true || this.getAttribute('aria-readonly') === 'true') {
      return { ok: false, reason: 'control_readonly' };
    }
    const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (!desc || typeof desc.set !== 'function') return { ok: false, reason: 'setter_unavailable' };
    desc.set.call(this, value);
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    if (this.value !== value) return { ok: false, reason: 'value_rejected' };
    return { ok: true };
  }
  if (tag === 'SELECT') {
    if (this.multiple) return { ok: false, reason: 'unsupported_control' };
    const options = Array.from(this.options || []);
    const off = opt => Boolean(opt.disabled || (opt.parentElement?.tagName === 'OPTGROUP' && opt.parentElement.disabled));
    const picked = options.find(o => o.value === value)
      || options.find(o => String(o.text || '').trim() === value)
      || options.find(o => String(o.text || '').trim().toLowerCase() === String(value).toLowerCase());
    if (!picked) return { ok: false, reason: 'option_not_found' };
    if (off(picked)) return { ok: false, reason: 'option_disabled' };
    const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (desc && typeof desc.set === 'function') desc.set.call(this, picked.value);
    else this.value = picked.value;
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    if (this.value !== picked.value) return { ok: false, reason: 'value_rejected' };
    return { ok: true };
  }
  if (this.isContentEditable) {
    if (this.getAttribute('aria-readonly') === 'true') return { ok: false, reason: 'control_readonly' };
    return { ok: false, reason: 'unsupported_control' };
  }
  return { ok: false, reason: 'unsupported_control' };
}`;

const workflowResolveFocused = `function () {
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return null;
  let el = document.activeElement;
  if (!el || el.nodeType !== 1) return null;
  let tag = String(el.tagName || '').toLowerCase();
  if (!tag || tag === 'body' || tag === 'html' || tag === 'iframe' || tag === 'frame') return null;
  while (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
    el = el.shadowRoot.activeElement;
    tag = String(el.tagName || '').toLowerCase();
    if (tag === 'iframe' || tag === 'frame') return null;
  }
  return el.isConnected ? el : null;
}`;

const workflowInspectFocused = `function () {
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
    return { ok: false, reason: 'unfocused_document' };
  }
  let el = document.activeElement;
  if (!el || el.nodeType !== 1) return { ok: false, reason: 'no_focused_element' };
  let tag = String(el.tagName || '').toLowerCase();
  if (!tag || tag === 'body' || tag === 'html') return { ok: false, reason: 'unfocused_element' };
  if (tag === 'iframe' || tag === 'frame') return { ok: false, reason: 'child_frame_focus' };
  while (el.shadowRoot && el.shadowRoot.activeElement && el.shadowRoot.activeElement !== el) {
    el = el.shadowRoot.activeElement;
    tag = String(el.tagName || '').toLowerCase();
    if (tag === 'iframe' || tag === 'frame') return { ok: false, reason: 'child_frame_focus' };
  }
  if (!el.isConnected) return { ok: false, reason: 'no_focused_element' };
  if ((typeof el.matches === 'function' && el.matches(':disabled'))
    || el.getAttribute('aria-disabled') === 'true'
    || (typeof el.closest === 'function' && Boolean(el.closest(':disabled, [aria-disabled="true"]')))) {
    return { ok: false, reason: 'disabled_element' };
  }
  const SENSITIVE_RE = /\\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\\b|密码|验证码|口令|密钥/i;
  const RISKY_RE = /\\b(?:submit|pay|payment|order|buy|purchase|checkout|send|delete|remove|transfer|confirm|publish)\\b|提交|下单|支付|付款|发送|删除|确认|购买|转账|发布/i;
  const attr = k => String(el.getAttribute(k) || '').trim();
  const attrType = attr('type').toLowerCase();
  const propType = typeof el.type === 'string' ? el.type.toLowerCase().trim() : '';
  const type = propType || attrType;
  const ac = attr('autocomplete').toLowerCase().split(/\\s+/).filter(Boolean);
  if ((tag === 'input' && (type === 'password' || type === 'hidden'))
    || ac.some(tok => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))
    || SENSITIVE_RE.test([attr('name'), attr('id'), attr('aria-label'), attr('placeholder')].filter(Boolean).join(' '))) {
    return { ok: false, reason: 'sensitive_focus' };
  }
  const role = attr('role').toLowerCase();
  const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
  const ariaLabel = attr('aria-label').replace(/\\s+/g, ' ').trim();
  const inForm = Boolean(el.form || (typeof el.closest === 'function' && el.closest('form')));
  const risky = inForm
    || type === 'submit'
    || RISKY_RE.test([text, ariaLabel, attr('name'), attr('id')].filter(Boolean).join(' '))
    || ((tag === 'button' || role === 'button' || tag === 'a' || role === 'link') && !text && !ariaLabel);
  return { ok: true, tag, inForm, risky };
}`;

// Static MV3 isolated-world demonstration recorder. Verifies top-frame and exact
// expectedOrigin in-page, never reads input values/HTML/cookies/storage, and
// only observes e.isTrusted === true events.
function installExtensionWorkflowRecorder(expectedOrigin, recordToken) {
  if (typeof window !== 'undefined' && window !== window.top) return;
  if (typeof location !== 'undefined' && expectedOrigin && location.origin !== expectedOrigin) return;
  if (globalThis.__wcuRecorderInstalled) {
    if (globalThis.__wcuRecorderToken === recordToken) {
      globalThis.__wcuRecorderActive = true;
      return;
    }
    try { globalThis.__wcuRecorderCleanup?.(); } catch {}
  }
  globalThis.__wcuRecorderInstalled = true;
  globalThis.__wcuRecorderActive = true;
  globalThis.__wcuRecorderToken = recordToken;

  const DYNAMIC_ID_RE = /^(?:[0-9]+|ember\d+|react-[a-z0-9_-]+|:r[0-9a-z]+:|mui-[0-9]+|radix-[0-9a-z:-]+|ng-[a-z0-9-]+|__BVID__.*|[a-f0-9]{8,}|[a-f0-9]{8}-[a-f0-9-]{4,})$/i;
  const DYNAMIC_CLASS_RE = /^(?:css-[a-z0-9]+|sc-[a-zA-Z0-9]+|jsx-[0-9]+|_[a-zA-Z0-9]{5,}|[a-z]+_[a-zA-Z0-9]{5,})$/;
  const CAPTCHA_RE = /captcha|recaptcha|hcaptcha|turnstile|arkose|geetest|验证码/i;
  const SENSITIVE_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥/i;
  const PRIVATE_ATTR_RE = /\b(?:password|passwd|pwd|otp|one[-_ ]?time|totp|verification[-_ ]?code|pin|cvv|cvc|secret|token|auth|session|cookie|api[-_ ]?key|ssn|card|credit|bank|iban|account[-_ ]?no|phone|mobile|email|mail|passport|id[-_ ]?card|cc-number|cc-csc|cc-exp|cc-name)\b|密码|验证码|口令|密钥|邮箱|手机|电话|身份证|银行卡|卡号|账户/i;

  function cssEscape(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(str);
    return String(str).replace(/([!"#$%&'()*+,./:;<=>?@[\\]^`{|}~\s])/g, '\\$1');
  }
  function attrEscape(str) {
    return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }
  function isUnique(selector) {
    if (!selector || selector.length > 300) return false;
    try { return document.querySelectorAll(selector).length === 1; } catch { return false; }
  }
  function isSafeSelectorValue(raw, maxLen = 80) {
    const val = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!val || val.length > maxLen) return false;
    if (/[\x00-\x1f\x7f]/.test(val)) return false;
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(val)) return false;
    if (/(?:[?&][^=\s]+=|Bearer\s+|eyJ[A-Za-z0-9_-]{8,}|[0-9a-f]{16,}|\d{6,})/i.test(val)) return false;
    if (PRIVATE_ATTR_RE.test(val)) return false;
    return true;
  }
  function buildPureStructuralPath(el) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 6; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(s => s.tagName === cur.tagName);
        if (siblings.length > 1) seg += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      const cand = parts.join(' > ');
      if (isUnique(cand)) return cand;
    }
    return parts.join(' > ');
  }
  function buildRelativePath(el) {
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      const classes = Array.from(cur.classList || []).filter(c => c && !DYNAMIC_CLASS_RE.test(c) && /^[A-Za-z_-][A-Za-z0-9_-]{0,40}$/.test(c) && isSafeSelectorValue(c, 40)).slice(0, 2);
      if (classes.length) seg += classes.map(c => '.' + cssEscape(c)).join('');
      if (cur.parentElement) {
        const siblings = Array.from(cur.parentElement.children).filter(s => s.tagName === cur.tagName);
        if (siblings.length > 1) seg += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      const cand = parts.join(' > ');
      if (isUnique(cand)) return cand;
    }
    return parts.join(' > ');
  }
  function extractSelectors(el, { structuralOnly = false } = {}) {
    const candidates = [];
    const add = sel => { if (typeof sel === 'string' && sel && sel.length <= 300 && !candidates.includes(sel)) candidates.push(sel); };
    if (structuralOnly) {
      const pure = buildPureStructuralPath(el);
      if (pure && isUnique(pure)) add(pure);
      return candidates;
    }
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy']) {
      const val = el.getAttribute(attr);
      if (val && isSafeSelectorValue(val, 60)) {
        const sel = '[' + attr + '="' + attrEscape(val) + '"]';
        if (isUnique(sel)) add(sel);
      }
    }
    if (el.id && !DYNAMIC_ID_RE.test(el.id) && isSafeSelectorValue(el.id, 60)) {
      const idSel = '#' + cssEscape(el.id);
      if (isUnique(idSel)) add(idSel);
    }
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel && isSafeSelectorValue(ariaLabel, 60)) {
      const role = el.getAttribute('role');
      const safeRole = role && /^[a-z][a-z0-9-]{0,30}$/i.test(role) ? role : '';
      const roleSel = safeRole ? '[role="' + attrEscape(safeRole) + '"][aria-label="' + attrEscape(ariaLabel) + '"]' : tag + '[aria-label="' + attrEscape(ariaLabel) + '"]';
      const bareAria = '[aria-label="' + attrEscape(ariaLabel) + '"]';
      if (isUnique(roleSel)) add(roleSel);
      else if (isUnique(bareAria)) add(bareAria);
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && isSafeSelectorValue(nameAttr, 60) && (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button')) {
      const nameSel = tag + '[name="' + attrEscape(nameAttr) + '"]';
      if (isUnique(nameSel)) add(nameSel);
    }
    const rel = buildRelativePath(el);
    if (rel && isUnique(rel)) add(rel);
    const pure = buildPureStructuralPath(el);
    if (pure && isUnique(pure)) add(pure);
    if (!candidates.length && pure) add(pure);
    return candidates.slice(0, 4);
  }
  function scrubShortHint(raw) {
    const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return undefined;
    if (!isSafeSelectorValue(cleaned, 60)) return undefined;
    return cleaned.slice(0, 60);
  }
  function findLabelText(el) {
    if (!el) return '';
    const aria = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || '';
    if (aria) return String(aria).slice(0, 80);
    if (el.id) {
      try { const lbl = document.querySelector('label[for="' + attrEscape(el.id) + '"]'); if (lbl) return String(lbl.textContent || '').trim().slice(0, 80); } catch {}
    }
    const wrapping = el.closest && el.closest('label');
    return wrapping ? String(wrapping.textContent || '').trim().slice(0, 80) : '';
  }
  function isCaptchaElement(el) {
    let cur = el;
    for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++, cur = cur.parentElement) {
      const desc = [cur.id, typeof cur.className === 'string' ? cur.className : '', cur.getAttribute('name'), cur.getAttribute('aria-label'), cur.getAttribute('title'), cur.getAttribute('data-sitekey'), cur.getAttribute('src')].filter(Boolean).join(' ');
      if (CAPTCHA_RE.test(desc)) return true;
      if (cur.querySelector && cur.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], [data-sitekey]')) return true;
    }
    return false;
  }
  function isEditableInput(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select' || el.isContentEditable) return true;
    if (tag !== 'input') return false;
    const type = String(el.getAttribute('type') || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(type);
  }
  function isSensitive(el) {
    const type = String(el.getAttribute('type') || '').toLowerCase();
    if (type === 'password' || type === 'hidden') return true;
    const acTokens = String(el.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (acTokens.some(tok => tok === 'current-password' || tok === 'new-password' || tok === 'one-time-code' || tok.startsWith('cc-'))) return true;
    const hints = [el.getAttribute('name'), el.id, el.getAttribute('aria-label'), el.getAttribute('placeholder'), findLabelText(el)].filter(Boolean).join(' ');
    return SENSITIVE_RE.test(hints);
  }
  function emit(payload) {
    if (!globalThis.__wcuRecorderActive) return;
    if (typeof location !== 'undefined' && expectedOrigin && location.origin !== expectedOrigin) return;
    if (typeof globalThis.__wcuRecordEvent !== 'function') return;
    try { globalThis.__wcuRecordEvent(JSON.stringify({ ...payload, token: recordToken })); } catch {}
  }
  const onClick = e => {
    if (!e || e.isTrusted !== true) return;
    const raw = e.target;
    if (!raw || raw.nodeType !== 1) return;
    const el = raw.closest('button, a, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"]') || raw;
    if (isCaptchaElement(el)) {
      const pureSel = extractSelectors(el, { structuralOnly: true });
      emit({ kind: 'captcha_barrier', ...(pureSel[0] ? { selector: pureSel[0] } : {}) });
      return;
    }
    if (isEditableInput(el)) return;
    const sensitive = isSensitive(el);
    const selectors = extractSelectors(el, { structuralOnly: sensitive });
    if (!selectors.length) return;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : String(el.getAttribute('type') || '');
    const role = String(el.getAttribute('role') || '').toLowerCase() || undefined;
    const textHint = sensitive ? undefined : scrubShortHint(el.innerText || el.textContent || '');
    emit({
      kind: 'click', tag, inputType, role, sensitive, selector: selectors[0], fallbackSelectors: selectors.slice(1),
      ariaLabel: sensitive ? undefined : scrubShortHint(el.getAttribute('aria-label')),
      name: sensitive ? undefined : scrubShortHint(el.getAttribute('name')),
      id: !sensitive && el.id && !DYNAMIC_ID_RE.test(el.id) && isSafeSelectorValue(el.id, 60) ? el.id : undefined, textHint,
      isSubmit: Boolean(el.closest('form') && ((tag === 'button' && (inputType === '' || inputType === 'submit')) || (tag === 'input' && inputType === 'submit')))
    });
  };
  const onInputOrChange = e => {
    if (!e || e.isTrusted !== true) return;
    const el = e.target;
    if (!isEditableInput(el)) return;
    if (isCaptchaElement(el)) {
      const pureSel = extractSelectors(el, { structuralOnly: true });
      emit({ kind: 'captcha_barrier', ...(pureSel[0] ? { selector: pureSel[0] } : {}) });
      return;
    }
    const sensitive = isSensitive(el);
    const selectors = extractSelectors(el, { structuralOnly: sensitive });
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
    if (sensitive) {
      emit({
        kind: 'set_value', tag, inputType, sensitive: true,
        ...(selectors[0] ? { selector: selectors[0] } : {}),
        ...(selectors.length > 1 ? { fallbackSelectors: selectors.slice(1) } : {})
      });
      return;
    }
    if (!selectors.length) return;
    emit({
      kind: 'set_value', tag, inputType,
      autocomplete: el.getAttribute('autocomplete') || undefined,
      ariaLabel: scrubShortHint(el.getAttribute('aria-label')),
      placeholder: scrubShortHint(el.getAttribute('placeholder')),
      name: scrubShortHint(el.getAttribute('name')),
      id: el.id && !DYNAMIC_ID_RE.test(el.id) && isSafeSelectorValue(el.id, 60) ? el.id : undefined,
      labelHint: scrubShortHint(findLabelText(el)),
      sensitive: false, selector: selectors[0], fallbackSelectors: selectors.slice(1)
    });
  };
  const onSubmit = e => {
    if (!e || e.isTrusted !== true) return;
    const form = e.target;
    if (!form || form.nodeType !== 1) return;
    const selectors = extractSelectors(form, { structuralOnly: isSensitive(form) });
    emit({ kind: 'submit', selector: selectors[0] || 'form' });
  };
  const onKeyDown = e => {
    if (!e || e.isTrusted !== true) return;
    if (e.key === 'Enter') {
      const el = e.target;
      const isEl = Boolean(el && el.nodeType === 1);
      const sensitive = isEl ? isSensitive(el) : true;
      const selectors = isEl && !isCaptchaElement(el) ? extractSelectors(el, { structuralOnly: sensitive }) : [];
      emit({
        kind: 'keypress',
        key: 'Enter',
        sensitive,
        ...(selectors[0] ? { selector: selectors[0] } : {}),
        ...(selectors.length > 1 ? { fallbackSelectors: selectors.slice(1) } : {}),
        isSubmit: Boolean(el && el.closest && el.closest('form'))
      });
    }
  };
  document.addEventListener('click', onClick, { capture: true, passive: true });
  document.addEventListener('input', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('change', onInputOrChange, { capture: true, passive: true });
  document.addEventListener('submit', onSubmit, { capture: true, passive: true });
  document.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
  globalThis.__wcuRecorderCleanup = () => {
    globalThis.__wcuRecorderActive = false;
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('input', onInputOrChange, true);
    document.removeEventListener('change', onInputOrChange, true);
    document.removeEventListener('submit', onSubmit, true);
    document.removeEventListener('keydown', onKeyDown, true);
    delete globalThis.__wcuRecorderInstalled;
    delete globalThis.__wcuRecorderToken;
    delete globalThis.__wcuRecorderCleanup;
  };
}

function buildExtensionRecorderScript(expectedOrigin, recordToken) {
  return `(${installExtensionWorkflowRecorder.toString()})(${JSON.stringify(String(expectedOrigin ?? ''))}, ${JSON.stringify(String(recordToken ?? ''))});`;
}

globalThis.wcuPageOperations = Object.freeze({
  QUIET_SCRIPT, EDIT_KIND, DISABLED, OPTION_PICK, LABEL_CONTROL, SELECT_ALL, SELECT_OPTION, ACCEPTS, SET_VALUE, READ_VALUE, ON_TARGET, ELEMENT_FACTS, DEEP_FOCUS, FOCUSED_FIELD, FOCUSED_VALUE, SCROLL_POSITION, INDICATOR_SCRIPT,
  readSafeValue, expressions, functions, containsText, scrollPage,
  workflowResolveCount, workflowResolveNode, workflowInspectInput, workflowInspectClick, workflowSetValue, workflowResolveFocused, workflowInspectFocused, buildExtensionRecorderScript
});
}
