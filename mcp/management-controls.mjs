// Embedded in the authenticated management document. Keep the controls local
// and dependency free. Labels, values and option text are always plain text.
export function defineControls() {
  class Control extends HTMLElement {
    connectedCallback() {
      this.tabIndex = this.disabled ? -1 : 0;
      if (!this.hasAttribute('role')) this.setAttribute('role', this.constructor.role);
    }
    set name(value) { this.setAttribute('name', value); }
    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(value) {
      this.toggleAttribute('disabled', !!value);
      this.setAttribute('aria-disabled', String(!!value));
      this.tabIndex = value ? -1 : 0;
    }
    changed() { this.dispatchEvent(new Event('change', { bubbles: true })); }
  }

  class Action extends Control {
    static role = 'button';
    constructor() {
      super();
      this.addEventListener('click', event => {
        if (this.disabled) event.stopImmediatePropagation();
      }, true);
      this.addEventListener('keydown', event => {
        if (event.key !== ' ' && event.key !== 'Enter') return;
        event.preventDefault();
        if (!event.repeat) this.click();
      });
    }
  }
  class Switch extends Action {
    static role = 'switch';
    get checked() { return this.getAttribute('aria-checked') === 'true'; }
    set checked(value) { this.setAttribute('aria-checked', String(!!value)); }
    constructor() {
      super();
      this.addEventListener('click', () => {
        this.checked = !this.checked;
        this.changed();
      });
    }
  }

  class Editor extends Control {
    static role = 'textbox';
    // Preserve line breaks created by paste, Enter or an IME in a plaintext editor.
    get value() { return this.multiline && this.isConnected ? this.innerText : this.textContent; }
    set value(value) { this.textContent = this.committed = String(value ?? ''); }
    set placeholder(value) { this.setAttribute('data-placeholder', value); }
    set disabled(value) {
      super.disabled = value;
      this.contentEditable = value ? 'false' : 'plaintext-only';
    }
    get disabled() { return super.disabled; }
    select() {
      this.focus();
      getSelection().selectAllChildren(this);
    }
    connectedCallback() {
      super.connectedCallback();
      this.contentEditable = this.disabled ? 'false' : 'plaintext-only';
      if (this.inputMode !== 'numeric') this.setAttribute('aria-multiline', String(!!this.multiline));
      this.toggleAttribute('multiline', !!this.multiline);
    }
    constructor() {
      super();
      this.addEventListener('input', event => {
        if (event.isComposing) return;
        const value = this.multiline ? this.value : this.value.replace(/[\r\n]+/g, ' ');
        if (!value || value !== this.value) this.textContent = value;
        if (this.maxLength && value.length > this.maxLength) {
          this.textContent = value.slice(0, this.maxLength);
          getSelection().collapse(this, this.childNodes.length);
        }
      });
      this.addEventListener('keydown', event => {
        if (event.isComposing || this.disabled) return;
        if (this.inputMode === 'numeric' && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          const value = Number(this.value);
          if (!Number.isSafeInteger(value)) return;
          this.value = Math.min(this.maximum ?? Number.MAX_SAFE_INTEGER,
            Math.max(this.minimum ?? Number.MIN_SAFE_INTEGER, value + (event.key === 'ArrowUp' ? 1 : -1)));
          this.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (event.key === 'Escape' && this.inputMode === 'search') {
          event.preventDefault();
          this.value = '';
          this.dispatchEvent(new Event('input', { bubbles: true }));
        } else if (event.key === 'Enter' && !this.multiline) {
          event.preventDefault();
          this.blur();
        }
      });
      this.addEventListener('blur', () => {
        if (this.committed !== this.value) {
          this.committed = this.value;
          this.changed();
        }
      });
    }
  }

  let nextId = 0;
  class Picker extends Control {
    static role = 'combobox';
    options = [];
    selected = -1;
    cursor = -1;
    caption = document.createElement('span');
    menu = document.createElement('div');
    constructor() {
      super();
      this.menu.id = 'choices-' + ++nextId;
      this.menu.className = 'choices';
      this.menu.setAttribute('role', 'listbox');
      this.menu.popover = 'manual';
      this.addEventListener('click', event => {
        if (this.disabled || this.menu.contains(event.target)) return;
        if (this.controller) this.close();
        else this.show();
      });
      this.addEventListener('keydown', event => this.handleKey(event));
      this.addEventListener('blur', () => this.close());
    }
    connectedCallback() {
      super.connectedCallback();
      this.setAttribute('aria-controls', this.menu.id);
      this.menu.setAttribute('aria-label', this.getAttribute('aria-label') || '');
      this.setAttribute('aria-expanded', 'false');
      this.append(this.caption, this.menu);
    }
    disconnectedCallback() { this.close(); }
    add(label, value) {
      const i = this.options.length;
      const node = document.createElement('div');
      node.setAttribute('role', 'option');
      node.id = this.menu.id + '-' + i;
      node.textContent = label;
      node.onmousedown = e => e.preventDefault();
      node.onclick = event => { event.stopPropagation(); this.choose(i); };
      this.menu.append(node);
      this.options.push({ label, value, node });
      if (i === 0) this.value = value;
    }
    get value() { return this.options[this.selected]?.value ?? ''; }
    set value(value) {
      this.selected = this.options.findIndex(option => option.value === value);
      this.caption.textContent = this.options[this.selected]?.label ?? '';
      this.options.forEach(({ node }, i) => node.setAttribute('aria-selected', String(i === this.selected)));
    }
    choose(i) {
      if (this.disabled || !this.options[i]) return;
      const previous = this.selected;
      this.value = this.options[i].value;
      this.close();
      this.focus({ preventScroll: true });
      if (previous !== i) this.changed();
    }
    mark(i) {
      this.cursor = Math.max(0, Math.min(i, this.options.length - 1));
      this.options.forEach(({ node }, n) => node.classList.toggle('highlight', n === this.cursor));
      const node = this.options[this.cursor]?.node;
      if (!node) return;
      this.setAttribute('aria-activedescendant', node.id);
      node.scrollIntoView({ block: 'nearest' });
    }
    show() {
      if (this.disabled || this.controller || !this.options.length) return;
      this.focus({ preventScroll: true });
      const box = this.getBoundingClientRect();
      const above = innerHeight - box.bottom < 230 && box.top > innerHeight - box.bottom;
      const width = Math.min(Math.max(box.width, 206), innerWidth - 28);
      Object.assign(this.menu.style, {
        width: width + 'px', left: Math.max(12, Math.min(box.left, innerWidth - width - 14)) + 'px',
        maxHeight: Math.min(320, (above ? box.top : innerHeight - box.bottom) - 16) + 'px',
        top: above ? 'auto' : box.bottom + 6 + 'px', bottom: above ? innerHeight - box.top + 6 + 'px' : 'auto'
      });
      this.controller = new AbortController();
      const { signal } = this.controller;
      document.addEventListener('pointerdown', event => {
        if (!this.contains(event.target)) this.close();
      }, { signal, capture: true });
      window.addEventListener('resize', () => this.close(), { signal });
      window.addEventListener('scroll', event => {
        if (event.target !== this.menu) this.close();
      }, { signal, capture: true });
      this.setAttribute('aria-expanded', 'true');
      this.menu.showPopover();
      this.mark(this.selected);
    }
    close() {
      if (!this.controller) return;
      this.controller.abort();
      this.controller = null;
      if (this.menu.matches(':popover-open')) this.menu.hidePopover();
      this.setAttribute('aria-expanded', 'false');
      this.removeAttribute('aria-activedescendant');
    }
    handleKey(event) {
      if (this.disabled || event.ctrlKey || event.metaKey) return;
      const key = event.key;
      if (key === 'Tab') return this.close();
      if (key === 'Escape') {
        if (!this.controller) return;
        event.preventDefault();
        return this.close();
      }
      if (key === 'Enter' || key === ' ') {
        event.preventDefault();
        return this.controller ? this.choose(this.cursor) : this.show();
      }
      let i = this.controller ? this.cursor : this.selected;
      if (key === 'ArrowDown') i++;
      else if (key === 'ArrowUp') i--;
      else if (key === 'Home') i = 0;
      else if (key === 'End') i = this.options.length - 1;
      else if (key.length === 1) {
        const now = performance.now();
        this.prefix = (now - this.typedAt < 600 ? this.prefix : '') + key.toLowerCase();
        this.typedAt = now;
        i = this.options.findIndex(o => o.label.toLowerCase().startsWith(this.prefix));
        if (i < 0) return;
      } else return;
      event.preventDefault();
      this.show();
      this.mark(i);
    }
  }

  class Dialog extends HTMLElement {
    get open() { return this.hasAttribute('open'); }
    showModal() {
      this.previous = document.activeElement;
      this.setAttribute('role', 'alertdialog');
      this.setAttribute('aria-modal', 'true');
      this.setAttribute('open', '');
      document.body.append(this);
      this.background = [...document.body.children].filter(el => el !== this && !el.inert);
      for (const el of this.background) el.inert = true;
      const actions = [...this.querySelectorAll('cu-button')];
      actions[0].focus();
      this.onkeydown = event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          if (this.oncancel) this.oncancel(event);
          else this.close();
        } else if (event.key === 'Tab') {
          event.preventDefault();
          const i = actions.indexOf(document.activeElement) + (event.shiftKey ? -1 : 1);
          actions[(i + actions.length) % actions.length].focus();
        }
      };
    }
    close() {
      this.removeAttribute('open');
      for (const el of this.background) el.inert = false;
      this.previous?.focus({ preventScroll: true });
    }
  }
  class Details extends HTMLElement {
    get open() { return this.hasAttribute('open'); }
    set open(value) {
      this.toggleAttribute('open', value);
      this.firstElementChild?.setAttribute('aria-expanded', String(value));
    }
    connectedCallback() {
      this.open = this.open;
      this.firstElementChild.onclick = () => { this.open = !this.open; };
    }
  }
  customElements.define('cu-details', Details);
  customElements.define('cu-button', Action);
  customElements.define('cu-switch', Switch);
  customElements.define('cu-picker', Picker);
  customElements.define('cu-editor', Editor);
  customElements.define('cu-dialog', Dialog);
}
