// @ts-check
/**
 * Tiny DOM toolkit for Studio. Everything is built with createElement and
 * text nodes: user data is never parsed as HTML (no innerHTML anywhere), so
 * a malicious row value or user name can't inject script into the console
 * that holds the service key.
 */

/** @typedef {string | number | boolean | null | undefined | Node | any[]} Child */

/**
 * Create an element. Attributes starting with "on" become event listeners;
 * `class`, `style` (object), `dataset` and boolean attributes are handled.
 * @param {string} tag
 * @param {Record<string, any> | null} [attrs]
 * @param {...Child} children
 * @returns {HTMLElement}
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = Array.isArray(v) ? v.filter(Boolean).join(' ') : String(v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value' || k === 'checked' || k === 'selected' || k === 'disabled') /** @type {any} */ (el)[k] = v;
    else if (k === 'href' && typeof v === 'string' && !/^(#|\/|https?:|mailto:|blob:)/.test(v))
      continue; // no javascript: URLs
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, children);
  return el;
}

/** @param {Node} parent @param {Child[]} children */
export function append(parent, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === true) continue;
    parent.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return parent;
}

/** @param {Node} el @param {...Child} children */
export function replace(el, ...children) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return append(el, children);
}

// ---------------------------------------------------------------------------- icons

/** Small inline SVG icons (built with DOM APIs, not markup strings). */
export const ICONS = {
  home: 'M3 10.5 12 3l9 7.5V21h-6v-6H9v6H3z',
  table: 'M3 4h18v16H3zM3 9h18M3 14h18M9 4v16',
  code: 'M8 6 2 12l6 6M16 6l6 6-6 6',
  users:
    'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6M22 19v-1a4 4 0 0 0-3-3.9M16 4.1a4 4 0 0 1 0 7.8',
  folder: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  hook: 'M6 3v8a6 6 0 0 0 12 0V9M15 6l3 3 3-3',
  shield: 'M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  key: 'M15 7a4 4 0 1 1-3.9 5H3v3h3v3h3v-3h2.1A4 4 0 0 1 15 7z',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  edit: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  logout: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h11',
  play: 'M7 4v16l13-8z',
  download: 'M12 4v12M6 10l6 6 6-6M4 20h16',
  upload: 'M12 20V8M6 14l6-6 6 6M4 4h16',
  lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
  chevron: 'M9 6l6 6-6 6',
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  chart: 'M4 20V10M10 20V4M16 20v-7M21 20H3',
  topology: 'M5 5h4v4H5zM15 5h4v4h-4zM10 15h4v4h-4zM9 7h6M7 9l5 6M17 9l-5 6',
  gauge: 'M4 18a8 8 0 1 1 16 0M12 18l4-6M3 18h18',
  plug: 'M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0zM12 17v5',
  spark: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2zM19 3v4M17 5h4',
  database:
    'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  menu: 'M4 6h16M4 12h16M4 18h16',
  sidebar: 'M4 4h16v16H4zM9 4v16',
  x: 'M6 6l12 12M18 6 6 18',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  columns: 'M4 4h16v16H4zM10 4v16M15 4v16',
  filter: 'M4 5h16l-6 7v6l-4 2v-8z',
  eye: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  branch: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9',
  notebook: 'M6 3h13v18H6zM9 3v18M12 8h4M12 12h4',
  book: 'M4 4h6a3 3 0 0 1 3 3v13a2 2 0 0 0-2-2H4zM20 4h-6a3 3 0 0 0-3 3v13a2 2 0 0 1 2-2h7z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  check: 'M5 12l5 5L20 7',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  radio: 'M12 12h.01M8.5 8.5a5 5 0 0 0 0 7M15.5 8.5a5 5 0 0 1 0 7M5.6 5.6a9 9 0 0 0 0 12.8M18.4 5.6a9 9 0 0 1 0 12.8',
  index: 'M4 6h10M4 12h16M4 18h7M18 4v6M15 7h6',
  zap: 'M13 2 4 14h7l-1 8 9-12h-7z',
  inspect: 'M4 4h16v12H4zM8 20h8M12 16v4',
  agent: 'M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4',
  package: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
  bell: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4zM10 21h4',
  help: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.7M12 17h.01',
  logs: 'M4 6h2M9 6h11M4 12h2M9 12h11M4 18h2M9 18h7',
  globe:
    'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z',
  pulse: 'M3 12h4l3-7 4 14 3-7h4',
  wave: 'M3 19h18M3 12c3-5 6 5 9 0s6 5 9 0',
  scale: 'M12 3v17M7 20h10M5 7h14M5 7l-3 6a3 3 0 0 0 6 0zM19 7l-3 6a3 3 0 0 0 6 0z',
  radar: 'M12 3a9 9 0 1 0 9 9M12 7a5 5 0 1 0 5 5M12 12l7-7',
  clipboard: 'M9 3h6v3H9zM7 4H5v17h14V4h-2M9 14l2 2 4-4',
  certificate: 'M4 4h16v11H4zM9 15v6l3-2 3 2v-6M8 8h8M8 11h4',
  building: 'M4 21V5l8-2v18M12 9h8v12M3 21h18M7 8h2M7 12h2M7 16h2M15 13h2M15 17h2',
  keyhole: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 8a2 2 0 0 0-1 3.7V16h2v-4.3A2 2 0 0 0 12 8z',
  meter: 'M4 20h16M6 20v-5M10 20V9M14 20v-8M18 20V5',
  sliders: 'M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4',
};

/** @param {keyof typeof ICONS} name */
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.appendChild(path);
  return svg;
}

// ---------------------------------------------------------------------------- feedback

/** @param {string} message @param {'ok' | 'error'} [kind] */
/**
 * A short message in the corner; with `action`, a button such as Undo.
 * @param {Child} message @param {'ok' | 'error' | 'warn' | string} [kind]
 * @param {{ label: string; run: () => unknown }} [action]
 */
export function toast(message, kind = 'ok', action) {
  let host = document.getElementById('toasts');
  if (!host) {
    host = h('div', { id: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(host);
  }
  const done = () => {
    t.classList.add('leaving');
    setTimeout(() => t.remove(), 160);
  };
  const t = h(
    'div',
    { class: ['toast', kind] },
    h(
      'span',
      { class: 'toast-icon', 'aria-hidden': 'true' },
      icon(kind === 'error' ? 'x' : kind === 'warn' ? 'bell' : 'check'),
    ),
    h('span', { class: 'toast-text' }, message),
    action
      ? h(
          'button',
          {
            type: 'button',
            class: 'ghost small toast-action',
            onclick: () => {
              done();
              void action.run();
            },
          },
          action.label,
        )
      : null,
  );
  host.appendChild(t);
  while (host.children.length > 3) host.firstElementChild?.remove();
  // An action (Undo) stays a little longer, so there is time to reach it.
  setTimeout(done, kind === 'error' ? 8000 : action ? 7000 : 3500);
}

/**
 * Show a modal dialog. `build` receives a `close` function and returns the
 * dialog body. Resolves with the value passed to close().
 * @template T
 * @param {string} title
 * @param {(close: (value?: T) => void) => Child} build
 * @returns {Promise<T | undefined>}
 */
export function dialog(title, build) {
  return new Promise((resolve) => {
    const dlg = /** @type {HTMLDialogElement} */ (h('dialog', { class: 'dialog' }));
    /** @param {T} [value] */
    const close = (value) => {
      dlg.close();
      dlg.remove();
      resolve(value);
    };
    append(dlg, [
      h(
        'header',
        null,
        h('h2', null, title),
        h('button', { class: 'ghost icon-only', 'aria-label': 'Close', onclick: () => close() }, '×'),
      ),
      build(close),
    ]);
    dlg.addEventListener('cancel', () => close());
    document.body.appendChild(dlg);
    dlg.showModal();
  });
}

/**
 * Deep links to "new" forms: when the hash carries `?new=true` (e.g. #/database/~indexes?new=true),
 * open the page's create form once the page is on screen. The flag is dropped from the address
 * (without a re-render), so reloading or going back does not open the form again.
 * @param {() => unknown} open
 */
export function openIfLinked(open) {
  const [path, qs = ''] = location.hash.split('?');
  const q = new URLSearchParams(qs);
  if (q.get('new') !== 'true') return;
  q.delete('new');
  const rest = q.toString();
  window.history.replaceState(
    window.history.state,
    '',
    `${location.pathname}${location.search}${path}${rest ? `?${rest}` : ''}`,
  );
  setTimeout(() => void open(), 0);
}

/** @param {string | Node} message @param {string} [confirmLabel] */
export function confirmDialog(message, confirmLabel = 'Delete') {
  return dialog('Are you sure?', (close) =>
    h(
      'div',
      null,
      typeof message === 'string' ? h('p', null, message) : message,
      h(
        'footer',
        null,
        h('button', { class: 'secondary', onclick: () => close(false) }, 'Cancel'),
        h('button', { class: 'danger', onclick: () => close(true) }, confirmLabel),
      ),
    ),
  ).then(Boolean);
}

/**
 * A form in a dialog. Fields describe inputs; resolves with the values, or undefined if cancelled.
 * @param {string} title
 * @param {{ name: string; label: string; type?: string; value?: any; placeholder?: string; options?: string[]; required?: boolean; hint?: string; step?: string; rows?: number; suggestions?: { value: string; label: string }[] }[]} fields
 * @param {string} [submitLabel]
 * @param {{ validate?: (values: Record<string, any>) => string | undefined; intro?: string }} [opts] a message keeps the dialog open; `intro` is shown above the fields
 * @returns {Promise<Record<string, any> | undefined>}
 */
export function formDialog(title, fields, submitLabel = 'Save', opts = {}) {
  return dialog(title, (close) => {
    /** @type {Record<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>} */
    const inputs = {};
    // Problems found before closing are shown here, so nothing typed is lost.
    const problem = h('p', { class: 'callout bad', role: 'alert', hidden: true });
    const form = h(
      'form',
      {
        class: 'form',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          /** @type {Record<string, any>} */
          const out = {};
          for (const f of fields) {
            const el = inputs[f.name];
            out[f.name] = f.type === 'checkbox' ? /** @type {HTMLInputElement} */ (el).checked : el.value;
          }
          const message = opts.validate?.(out);
          if (message) {
            replace(problem, message);
            problem.hidden = false;
            return;
          }
          close(out);
        },
      },
      opts.intro ? h('p', { class: 'muted' }, opts.intro) : null,
      fields.map((f) => {
        let input;
        if (f.type === 'textarea')
          input = h(
            'textarea',
            { name: f.name, rows: f.rows ?? 4, placeholder: f.placeholder, required: f.required },
            f.value ?? '',
          );
        else if (f.type === 'select')
          input = h(
            'select',
            { name: f.name },
            (f.options ?? []).map((o) => h('option', { value: o, selected: o === f.value }, o)),
          );
        else
          input = h('input', {
            name: f.name,
            list: f.suggestions?.length ? `dl-${f.name}` : undefined,
            type: f.type ?? 'text',
            value: f.type === 'checkbox' ? undefined : (f.value ?? ''),
            checked: f.type === 'checkbox' && !!f.value,
            placeholder: f.placeholder,
            required: f.required,
            step: f.step,
            autocomplete: 'off',
          });
        inputs[f.name] = /** @type {any} */ (input);
        return h(
          'label',
          { class: f.type === 'checkbox' ? 'check' : '' },
          f.type === 'checkbox' ? [input, h('span', null, f.label)] : [h('span', null, f.label), input],
          // Suggested values, e.g. rows of a referenced table: pick one or type any value.
          f.suggestions?.length
            ? h(
                'datalist',
                { id: `dl-${f.name}` },
                f.suggestions.map((o) => h('option', { value: o.value, label: o.label })),
              )
            : null,
          f.hint && h('small', null, f.hint),
        );
      }),
      problem,
      h(
        'footer',
        null,
        h('button', { type: 'button', class: 'secondary', onclick: () => close(undefined) }, 'Cancel'),
        h('button', { type: 'submit' }, submitLabel),
      ),
    );
    setTimeout(() => /** @type {HTMLElement | null} */ (form.querySelector('input,textarea,select'))?.focus(), 0);
    return form;
  });
}

// ---------------------------------------------------------------------------- formatting

/** @param {unknown} v */
/**
 * Keyboard behaviour for code editors (textareas): Tab indents (two spaces at the caret, or every
 * selected line, never replacing a selection), Shift+Tab is left to the browser, and Escape then
 * Tab leaves the editor, so keyboard users are never trapped (WCAG 2.1.2). Adds a hint for
 * screen readers.
 * @param {HTMLTextAreaElement} editor
 */
export function codeEditorKeys(editor) {
  let leave = false;
  const hint = h(
    'span',
    { class: 'sr-only', id: `${editor.id || 'editor'}-keys-${Math.random().toString(36).slice(2, 8)}` },
    'Tab indents. Press Escape, then Tab, to move to the next control.',
  );
  // Placed next to the editor once it is in the page.
  const place = () => {
    if (!hint.isConnected && editor.parentNode) editor.after(hint);
  };
  place();
  editor.addEventListener('focus', place);
  editor.setAttribute('aria-describedby', hint.id);
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      leave = true;
      return;
    }
    if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) {
      if (e.key !== 'Shift') leave = false;
      return;
    }
    if (leave) {
      leave = false;
      return; // the browser moves focus
    }
    e.preventDefault();
    const { selectionStart: start, selectionEnd: end, value } = editor;
    if (start === end) {
      editor.setRangeText('  ', start, end, 'end');
    } else {
      // Indent each selected line.
      const from = value.lastIndexOf('\n', start - 1) + 1;
      const block = value.slice(from, end).replace(/^/gm, '  ');
      editor.setRangeText(block, from, end, 'select');
    }
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/**
 * Copy text and say whether it worked. The Clipboard API is missing over plain http (a LAN address)
 * and can be refused; then the older copy command is tried, and as a last resort the text is shown
 * selected in a read-only field, to copy by hand. Never throws.
 * @param {string} text @param {string} [what] what was copied, for the message
 * @returns {Promise<boolean>}
 */
export async function copyText(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(what);
    return true;
  } catch {
    /* fall through */
  }
  const ta = /** @type {HTMLTextAreaElement} */ (
    h('textarea', { readonly: '', class: 'sr-only', 'aria-hidden': 'true' }, text)
  );
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  if (ok) {
    toast(what);
    return true;
  }
  await dialog('Copy this text', (close) => {
    const field = /** @type {HTMLTextAreaElement} */ (
      h(
        'textarea',
        { readonly: '', class: 'code', rows: Math.min(8, text.split('\n').length + 1), 'aria-label': 'Text to copy' },
        text,
      )
    );
    setTimeout(() => field.select());
    return h(
      'div',
      null,
      h('p', { class: 'muted' }, 'This browser did not allow copying. Select the text and copy it yourself.'),
      field,
      h('footer', null, h('button', { onclick: () => close(undefined) }, 'Done')),
    );
  });
  return false;
}

export function cell(v) {
  if (v === null || v === undefined) return h('span', { class: 'null' }, 'NULL');
  if (typeof v === 'boolean') return h('span', { class: ['bool', v ? 'true' : 'false'] }, String(v));
  if (typeof v === 'object') return h('code', { class: 'json', title: JSON.stringify(v, null, 2) }, JSON.stringify(v));
  const s = String(v);
  return s.length > 120 ? h('span', { title: s }, s.slice(0, 120) + '…') : s;
}

/** @param {number | string} n */
export function bytes(n) {
  let v = Number(n);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

/** @param {string | null | undefined} iso */
export function when(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 0) {
    const f = -s;
    if (f < 60) return 'in under a minute';
    if (f < 3600) return `in ${Math.ceil(f / 60)} min`;
    if (f < 86400) return `in ${Math.round(f / 3600)} h`;
    return d.toLocaleString();
  }
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return d.toLocaleString();
}

/** Quote a SQL identifier (for SQL that Studio composes itself). @param {string} name */
export function qi(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

/**
 * Text with Studio's own links (`#/…`, as findings write them) made clickable. Only in-app hash
 * links become anchors; anything else stays text. A link written in brackets keeps its brackets.
 * @param {string} text
 * @returns {Child[]}
 */
export function linkify(text) {
  return String(text)
    .split(/(#\/[^\s)]+)/)
    .flatMap((part, i) => {
      if (i % 2 === 0) return part ? [part] : [];
      const href = part.replace(/[.,;:]+$/, '');
      return [h('a', { href }, href), part.slice(href.length)];
    });
}

/**
 * A page's title, its actions on the right, and one or two lines on what the page is for. A longer
 * explanation is folded to two lines, with a button that shows all of it.
 * @param {Child} title @param {Child} [actions] @param {Child} [subtitle]
 */
export function pageHeader(title, actions, subtitle) {
  const sub = subtitle ? h('p', { class: 'muted page-sub' }, subtitle) : null;
  const more =
    sub && (sub.textContent ?? '').length > 150
      ? h(
          'button',
          {
            type: 'button',
            class: 'link-btn page-sub-more',
            'aria-expanded': 'false',
            onclick: () => {
              const open = sub.classList.toggle('open');
              more?.setAttribute('aria-expanded', String(open));
              if (more) more.textContent = open ? 'Less' : 'More';
            },
          },
          'More',
        )
      : null;
  if (more) sub?.classList.add('clamp');
  return h(
    'header',
    { class: 'page-header' },
    h('div', null, h('h1', null, title), sub, more),
    h('div', { class: 'actions' }, actions),
  );
}

/** Nothing to show yet: one look on every page. @param {Child} message */
export function empty(message) {
  return h(
    'div',
    { class: 'empty empty-plain' },
    h('span', { class: 'empty-icon', 'aria-hidden': 'true' }, icon('archive')),
    h('p', null, message),
  );
}

/**
 * An empty state that introduces a service with its architecture illustration (the level 2 art
 * shared with the homepage: the service, what it holds, and its link to PostgreSQL). Use it only
 * where a page has nothing to show yet; lists with data stay plain.
 * @param {'auth' | 'storage' | 'realtime' | 'functions' | 'webhooks'} service
 * @param {string} message
 * @param {Child} [action]
 */
export function emptyArt(service, message, action) {
  return h(
    'div',
    { class: 'empty empty-art' },
    h('img', { src: `/studio/art/feature-${service}.svg`, alt: '', width: 380, height: 240, decoding: 'async' }),
    h('p', null, message),
    action ?? null,
  );
}

/** @param {Child} label @param {Child} value @param {string} [tone] */
export function stat(label, value, tone) {
  return h(
    'div',
    { class: ['stat', tone] },
    h('div', { class: 'stat-value' }, value),
    h('div', { class: 'stat-label' }, label),
  );
}
