// @ts-check
import { api } from '../api.js';
import { barChart } from '../charts.js';
import {
  cell,
  codeEditorKeys,
  confirmDialog,
  dialog,
  empty,
  formDialog,
  h,
  icon,
  pageHeader,
  replace,
  toast,
  copyText,
} from '../dom.js';
import { reportError } from '../main.js';
import { matches, shortcutLabel } from '../shortcuts.js';
import { SQL_TEMPLATES, SQL_TEMPLATE_GROUPS, templateUnavailable } from './sql-templates.js';

/**
 * The SQL editor (design 09): several tabs, saved queries (private or shared, in folders, with
 * tags and favorites, linkable), a schema sidebar, autocomplete from the real schema, searchable
 * history, warnings before destructive statements, downloads and charts of results.
 */

const DRAFT = 'bauta.studio.sql';
const TABS = 'bauta.studio.sql.tabs';
const HISTORY = 'bauta.studio.sql.history';
const HISTORY_MAX = 100;

/** Storage keys that may hold queries: erased at sign-out. */
export const SQL_STORAGE_KEYS = [DRAFT, TABS, HISTORY];

const KEYWORDS =
  `SELECT FROM WHERE AND OR NOT NULL IS IN LIKE ILIKE BETWEEN EXISTS JOIN LEFT RIGHT INNER OUTER FULL CROSS ON USING
GROUP BY ORDER HAVING LIMIT OFFSET ASC DESC DISTINCT AS CASE WHEN THEN ELSE END INSERT INTO VALUES UPDATE SET DELETE RETURNING
CREATE TABLE VIEW INDEX FUNCTION TRIGGER POLICY ALTER DROP ADD COLUMN CONSTRAINT PRIMARY KEY REFERENCES DEFAULT UNIQUE CHECK
GRANT REVOKE WITH RECURSIVE UNION ALL EXCEPT INTERSECT COALESCE COUNT SUM AVG MIN MAX NOW BEGIN COMMIT ROLLBACK EXPLAIN ANALYZE
ENABLE ROW LEVEL SECURITY TRUE FALSE`.split(/\s+/);

/** @param {string} key @param {string} [fallback] */
function load(key, fallback = '') {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
/** @param {string} key @param {string} value */
function save(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

/** @typedef {{ id: string; title: string; sql: string; snippetId?: string; dirty?: boolean }} Tab */

/** @returns {{ tabs: Tab[]; active: string }} */
function loadTabs() {
  try {
    const t = JSON.parse(load(TABS, ''));
    if (Array.isArray(t.tabs) && t.tabs.length) return t;
  } catch {
    /* first visit, or an older draft */
  }
  const id = crypto.randomUUID();
  return { tabs: [{ id, title: 'Query 1', sql: load(DRAFT, 'SELECT now();') }], active: id };
}

/** @returns {string[]} */
function history() {
  try {
    return JSON.parse(load(HISTORY, '[]'));
  } catch {
    return [];
  }
}

/**
 * Completion candidates for the word being typed. After "x." it offers the columns of table x
 * (or of the table aliased x in the query); otherwise keywords, tables and columns.
 * @param {string} before the text before the caret
 * @param {{ schema: string; name: string; columns: { name: string; type: string }[] }[]} tables
 * @param {string} sql the whole query, for aliases
 * @returns {{ word: string; items: { label: string; detail: string }[] }}
 */
export function completions(before, tables, sql) {
  const m = /([A-Za-z_][\w$]*)\.([\w$]*)$/.exec(before);
  if (m) {
    const [, qual, word] = m;
    const lower = qual.toLowerCase();
    // An alias: "FROM orders o" / "JOIN public.items AS i"
    const alias = new RegExp(`(?:from|join)\\s+(?:([\\w$]+)\\.)?([\\w$]+)\\s+(?:as\\s+)?${qual}\\b`, 'i').exec(sql);
    const target =
      tables.find((t) => t.name.toLowerCase() === lower) ??
      (alias ? tables.find((t) => t.name === alias[2] && (!alias[1] || t.schema === alias[1])) : undefined);
    if (target)
      return {
        word,
        items: target.columns
          .filter((c) => c.name.toLowerCase().startsWith(word.toLowerCase()))
          .map((c) => ({ label: c.name, detail: c.type })),
      };
    const inSchema = tables.filter(
      (t) => t.schema.toLowerCase() === lower && t.name.toLowerCase().startsWith(word.toLowerCase()),
    );
    return { word, items: inSchema.map((t) => ({ label: t.name, detail: 'table' })) };
  }
  const w = /([A-Za-z_][\w$]*)$/.exec(before)?.[1] ?? '';
  if (w.length < 2) return { word: w, items: [] };
  const lw = w.toLowerCase();
  const items = [
    ...tables
      .filter((t) => t.name.toLowerCase().startsWith(lw))
      .map((t) => ({ label: t.schema === 'public' ? t.name : `${t.schema}.${t.name}`, detail: 'table' })),
    ...[...new Map(tables.flatMap((t) => t.columns.map((c) => [c.name, `${c.type} · ${t.name}`]))).entries()]
      .filter(([n]) => n.toLowerCase().startsWith(lw))
      .map(([label, detail]) => ({ label, detail })),
    ...KEYWORDS.filter((k) => k.toLowerCase().startsWith(lw) && k.toLowerCase() !== lw).map((k) => ({
      label: k,
      detail: 'keyword',
    })),
  ];
  return { word: w, items: items.slice(0, 12) };
}

export async function sqlPage() {
  const state = loadTabs();
  /** @type {any[]} */
  let tables = [];
  /** @type {{ snippets: any[]; folders: string[] }} */
  let saved = { snippets: [], folders: [] };

  const editor = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      class: 'sql-editor',
      spellcheck: 'false',
      'aria-label': 'SQL',
      'aria-autocomplete': 'list',
      placeholder: 'SELECT * FROM public.todos LIMIT 10;',
    })
  );
  const readOnly = /** @type {HTMLInputElement} */ (
    h('input', { type: 'checkbox', checked: load('bauta.studio.sql.ro') === '1' })
  );
  const output = h(
    'div',
    { class: 'sql-output' },
    empty(`Run a query to see results. ${shortcutLabel('run')} runs; ${shortcutLabel('complete')} completes.`),
  );
  const status = h('span', { class: 'muted' });
  const tabBar = h('div', { class: 'sql-tabs', role: 'tablist', 'aria-label': 'Queries' });
  const suggest = h('ul', { class: 'suggest', role: 'listbox', hidden: true });
  const savedList = h('div', { class: 'saved-list' });
  const schemaList = h('div', { class: 'schema-list' });

  const active = () => /** @type {Tab} */ (state.tabs.find((t) => t.id === state.active) ?? state.tabs[0]);
  const persist = () => {
    active().sql = editor.value;
    save(TABS, JSON.stringify(state));
  };

  function renderTabs() {
    replace(
      tabBar,
      state.tabs.map((t) =>
        h(
          'div',
          { class: ['sql-tab', t.id === state.active ? 'active' : ''], role: 'presentation' },
          h(
            'button',
            {
              class: 'ghost small',
              role: 'tab',
              'aria-selected': t.id === state.active ? 'true' : 'false',
              onclick: () => switchTo(t.id),
            },
            t.snippetId ? '★ ' : '',
            t.title,
            t.dirty ? ' •' : '',
          ),
          state.tabs.length > 1
            ? h(
                'button',
                { class: 'ghost icon-only', 'aria-label': `Close ${t.title}`, onclick: () => closeTab(t.id) },
                '×',
              )
            : null,
        ),
      ),
      h('button', { class: 'ghost small', 'aria-label': 'New tab', onclick: () => newTab() }, icon('plus')),
    );
  }

  /** @param {string} id */
  function switchTo(id) {
    persist();
    state.active = id;
    editor.value = active().sql;
    renderTabs();
    persist();
    editor.focus();
  }

  /** @param {string} [sql] @param {string} [title] @param {string} [snippetId] */
  function newTab(sql = '', title, snippetId) {
    persist();
    const existing = snippetId ? state.tabs.find((t) => t.snippetId === snippetId) : undefined;
    if (existing) return switchTo(existing.id);
    const id = crypto.randomUUID();
    state.tabs.push({ id, title: title ?? `Query ${state.tabs.length + 1}`, sql, snippetId });
    if (state.tabs.length > 20) state.tabs.shift();
    switchTo(id);
  }

  /** @param {string} id */
  function closeTab(id) {
    const t = state.tabs.find((x) => x.id === id);
    if (t?.dirty && !window.confirm(`Close ${t.title}? Its unsaved changes are lost.`)) return;
    state.tabs = state.tabs.filter((x) => x.id !== id);
    if (state.active === id) state.active = state.tabs[state.tabs.length - 1].id;
    editor.value = active().sql;
    renderTabs();
    save(TABS, JSON.stringify(state));
  }

  // ------------------------------------------------------------------ running

  async function run() {
    const query = editor.value;
    if (!query.trim()) return;
    persist();
    save('bauta.studio.sql.ro', readOnly.checked ? '1' : '0');
    save(HISTORY, JSON.stringify([query, ...history().filter((q) => q !== query)].slice(0, HISTORY_MAX)));
    if (!readOnly.checked && !(await confirmRisky(query))) return;
    replace(status, 'Running…');
    replace(output, h('div', { class: 'loading' }, 'Running…'));
    try {
      const r = await api.sql(query, readOnly.checked);
      replace(status, `${r.duration_ms} ms`);
      if (r.error) {
        const pos = Number(r.error.position);
        const line = pos ? query.slice(0, pos).split('\n').length : null;
        replace(
          output,
          h(
            'div',
            { class: 'callout bad' },
            h('strong', null, 'Error'),
            r.error.code ? h('code', null, ` ${r.error.code}`) : null,
            line ? ` (line ${line})` : '',
            h('p', null, r.error.message),
            r.error.detail ? h('p', { class: 'muted' }, r.error.detail) : null,
            r.error.hint ? h('p', { class: 'muted' }, `Hint: ${r.error.hint}`) : null,
          ),
        );
        if (pos) {
          editor.focus();
          editor.setSelectionRange(pos - 1, pos);
        }
        return;
      }
      replace(output, r.results.map(resultView));
    } catch (e) {
      replace(status, '');
      replace(output, h('div', { class: 'callout bad' }, /** @type {Error} */ (e).message));
    }
  }

  // ------------------------------------------------------------------ autocomplete

  let picks = /** @type {{ label: string; detail: string }[]} */ ([]);
  let pick = 0;
  let word = '';
  const hideSuggest = () => {
    suggest.hidden = true;
    picks = [];
  };
  const drawSuggest = () => {
    suggest.hidden = false;
    replace(
      suggest,
      picks.map((p, i) =>
        h(
          'li',
          {
            role: 'option',
            'aria-selected': i === pick ? 'true' : 'false',
            class: i === pick ? 'active' : '',
            onmousedown: (/** @type {Event} */ e) => {
              e.preventDefault();
              pick = i;
              accept();
            },
          },
          h('span', null, p.label),
          h('small', { class: 'muted' }, p.detail),
        ),
      ),
    );
  };
  const showSuggest = (force = false) => {
    const before = editor.value.slice(0, editor.selectionStart);
    const c = completions(before, tables, editor.value);
    if (!c.items.length || (!force && c.items.length === 1 && c.items[0].label === c.word)) return hideSuggest();
    picks = c.items;
    word = c.word;
    pick = 0;
    drawSuggest();
  };
  const markDirty = () => {
    const t = active();
    if (t.snippetId && !t.dirty) {
      t.dirty = true;
      renderTabs();
    }
    persist();
  };
  const accept = () => {
    const p = picks[pick];
    if (!p) return;
    const end = editor.selectionStart;
    editor.setRangeText(p.label, end - word.length, end, 'end');
    hideSuggest();
    markDirty();
    editor.focus();
  };

  editor.addEventListener('input', () => {
    markDirty();
    showSuggest();
  });
  // Hide on blur, unless focus came back (a click on a suggestion, or a stale timer).
  editor.addEventListener('blur', () =>
    setTimeout(() => {
      if (document.activeElement !== editor) hideSuggest();
    }, 150),
  );
  editor.addEventListener('keydown', (e) => {
    if (!suggest.hidden && picks.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        pick = (pick + (e.key === 'ArrowDown' ? 1 : picks.length - 1)) % picks.length;
        return drawSuggest();
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        return accept();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        return hideSuggest();
      }
    }
    if (matches('complete', e)) {
      e.preventDefault();
      return showSuggest(true);
    }
    if (matches('run', e)) {
      e.preventDefault();
      hideSuggest();
      void run();
    }
    if (matches('save', e)) {
      e.preventDefault();
      void saveQuery();
    }
  });
  codeEditorKeys(editor);

  /** Insert text at the caret (from the schema sidebar). @param {string} text */
  const insert = (text) => {
    editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end');
    markDirty();
    editor.focus();
  };

  // ------------------------------------------------------------------ saved queries

  async function loadSaved(/** @type {Record<string, string>} */ q = {}) {
    try {
      saved = await api.get('/admin/v1/sql/snippets', q);
    } catch (e) {
      saved = { snippets: [], folders: [] };
      if (/** @type {any} */ (e).status !== 403) reportError(e);
    }
    drawSaved();
  }

  function drawSaved() {
    /** @type {Map<string, any[]>} */
    const byFolder = new Map();
    for (const s of saved.snippets) {
      const k = s.favorite ? '★ Favorites' : (s.folder ?? '');
      if (!byFolder.has(k)) byFolder.set(k, []);
      byFolder.get(k)?.push(s);
    }
    replace(
      savedList,
      saved.snippets.length
        ? [...byFolder.entries()].map(([folder, list]) =>
            h(
              'details',
              { open: true },
              h('summary', null, folder || 'Unfiled'),
              h(
                'ul',
                null,
                list.map((s) =>
                  h(
                    'li',
                    null,
                    h(
                      'button',
                      {
                        class: 'ghost small link',
                        title: s.description ?? s.sql.slice(0, 300),
                        onclick: () => newTab(s.sql, s.name, s.id),
                      },
                      s.name,
                    ),
                    s.shared ? h('small', { class: 'badge', title: `Shared by ${s.owner}` }, 'team') : null,
                    s.tags.length
                      ? h('small', { class: 'muted' }, ` ${s.tags.map((/** @type {string} */ t) => `#${t}`).join(' ')}`)
                      : null,
                  ),
                ),
              ),
            ),
          )
        : h('p', { class: 'muted fine' }, `Save a query (${shortcutLabel('save')}) to keep it here.`),
    );
  }

  async function saveQuery() {
    const t = active();
    persist();
    try {
      if (t.snippetId) {
        await api.patch(`/admin/v1/sql/snippets/${t.snippetId}`, { sql: editor.value });
        t.dirty = false;
        renderTabs();
        persist();
        toast('Saved');
        return loadSaved();
      }
      const r = await formDialog(
        'Save query',
        [
          { name: 'name', label: 'Name', required: true, value: t.title.startsWith('Query ') ? '' : t.title },
          {
            name: 'folder',
            label: 'Folder',
            placeholder: 'Reports',
            hint: saved.folders.length ? `Existing: ${saved.folders.join(', ')}` : undefined,
          },
          { name: 'tags', label: 'Tags', placeholder: 'billing, weekly' },
          { name: 'description', label: 'Description', type: 'textarea' },
          { name: 'shared', label: 'Share with the team', type: 'checkbox' },
        ],
        'Save',
      );
      if (!r) return;
      const res = await api.post('/admin/v1/sql/snippets', {
        name: r.name,
        sql: editor.value,
        folder: r.folder || null,
        description: r.description || null,
        tags: String(r.tags)
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
        shared: r.shared,
      });
      t.snippetId = res.id;
      t.title = r.name;
      t.dirty = false;
      renderTabs();
      persist();
      toast('Saved');
      await loadSaved();
    } catch (e) {
      reportError(e);
    }
  }

  /** The current tab's saved query: favorite, share, link, delete. */
  async function queryMenu() {
    const t = active();
    if (!t.snippetId) return saveQuery();
    /** @type {any} */
    let s;
    try {
      s = await api.get(`/admin/v1/sql/snippets/${t.snippetId}`);
    } catch (e) {
      return reportError(e);
    }
    const link = `${location.origin}${location.pathname}#/sql?snippet=${s.id}`;
    await dialog(s.name, (close) =>
      h(
        'div',
        { class: 'form' },
        h(
          'p',
          { class: 'muted' },
          `${s.shared ? 'Shared with the team' : 'Private'} · owner ${s.owner} · updated ${new Date(s.updated_at).toLocaleString()}`,
        ),
        s.description ? h('p', null, s.description) : null,
        h(
          'footer',
          null,
          h(
            'button',
            {
              class: 'secondary',
              onclick: async () => {
                await api.put(`/admin/v1/sql/snippets/${s.id}/favorite`, { favorite: !s.favorite }).catch(reportError);
                close(undefined);
                await loadSaved();
              },
            },
            s.favorite ? '☆ Unfavorite' : '★ Favorite',
          ),
          s.mine
            ? h(
                'button',
                {
                  class: 'secondary',
                  onclick: async () => {
                    await api.patch(`/admin/v1/sql/snippets/${s.id}`, { shared: !s.shared }).catch(reportError);
                    close(undefined);
                    await loadSaved();
                  },
                },
                s.shared ? 'Make private' : 'Share with the team',
              )
            : null,
          s.shared
            ? h(
                'button',
                {
                  class: 'secondary',
                  onclick: () => void copyText(link, 'Link copied'),
                },
                'Copy link',
              )
            : null,
          s.mine
            ? h(
                'button',
                {
                  class: 'danger',
                  onclick: async () => {
                    close(undefined);
                    if (!(await confirmDialog(`Delete the saved query ${s.name}?`))) return;
                    try {
                      await api.del(`/admin/v1/sql/snippets/${s.id}`);
                      delete t.snippetId;
                      t.dirty = false;
                      renderTabs();
                      persist();
                      await loadSaved();
                    } catch (e) {
                      reportError(e);
                    }
                  },
                },
                'Delete',
              )
            : null,
          h('button', { onclick: () => close(undefined) }, 'Close'),
        ),
      ),
    );
  }

  // ------------------------------------------------------------------ history

  async function historyDialog() {
    const all = history();
    await dialog('History', (close) => {
      const list = h('ul', { class: 'history-list' });
      const draw = (/** @type {string} */ q) => {
        const ql = q.toLowerCase();
        const found = all.filter((x) => x.toLowerCase().includes(ql));
        replace(
          list,
          found.length
            ? found.map((x) =>
                h(
                  'li',
                  null,
                  h(
                    'button',
                    {
                      class: 'ghost small link',
                      onclick: () => {
                        close(undefined);
                        newTab(x, 'From history');
                      },
                    },
                    h('code', null, x.replace(/\s+/g, ' ').slice(0, 160)),
                  ),
                ),
              )
            : h('li', { class: 'muted' }, all.length ? 'No match.' : 'No queries yet.'),
        );
      };
      draw('');
      return h(
        'div',
        { class: 'form' },
        h('input', {
          type: 'search',
          placeholder: 'Search your last 100 queries',
          'aria-label': 'Search history',
          oninput: (/** @type {Event} */ e) => draw(/** @type {HTMLInputElement} */ (e.target).value),
        }),
        list,
        h('p', { class: 'fine muted' }, 'Kept in this browser only, and erased when you sign out.'),
        h('footer', null, h('button', { onclick: () => close(undefined) }, 'Close')),
      );
    });
  }

  // ------------------------------------------------------------------ schema sidebar

  async function loadSchema() {
    let failed = '';
    try {
      tables = (await api.get('/admin/v1/database/snapshot')).tables;
    } catch (e) {
      tables = [];
      // Say so: "No tables yet" would be wrong when the schema simply couldn't be read.
      failed = /** @type {Error} */ (e).message ?? String(e);
    }
    if (failed) {
      replace(schemaList, h('p', { class: 'muted fine', role: 'alert' }, `Couldn't load the schema: ${failed}`));
      return;
    }
    replace(
      schemaList,
      tables.length
        ? tables.map((t) =>
            h(
              'details',
              null,
              h(
                'summary',
                null,
                h(
                  'button',
                  {
                    class: 'ghost small link',
                    title: 'Insert the table name',
                    onclick: (/** @type {Event} */ e) => {
                      e.preventDefault();
                      insert(t.schema === 'public' ? t.name : `${t.schema}.${t.name}`);
                    },
                  },
                  t.schema === 'public' ? t.name : `${t.schema}.${t.name}`,
                ),
              ),
              h(
                'ul',
                null,
                t.columns.map((/** @type {any} */ c) =>
                  h(
                    'li',
                    null,
                    h(
                      'button',
                      { class: 'ghost small link', onclick: () => insert(c.name), title: 'Insert the column name' },
                      c.name,
                    ),
                    h('small', { class: 'muted' }, ` ${c.type}`),
                  ),
                ),
              ),
            ),
          )
        : h('p', { class: 'muted fine' }, 'No tables yet.'),
    );
  }

  // ------------------------------------------------------------------ assemble

  const templates = h(
    'button',
    { class: 'secondary', type: 'button', onclick: () => void openGallery() },
    'Templates & quickstarts',
  );

  /** Browse templates and quickstarts; the chosen one opens in a new tab. */
  const openGallery = async (/** @type {string} */ only = '') => {
    const t = await sqlTemplateGallery(only);
    if (t) newTab(t.sql, t.title);
  };
  const wanted = new URLSearchParams(location.hash.split('?')[1] ?? '').get('templates');
  if (wanted !== null) setTimeout(() => void openGallery(wanted), 0);
  // #/sql?template=<id> opens one template in a new tab (links from the auth hooks page and elsewhere).
  const oneTemplate = SQL_TEMPLATES.find(
    (t) => t.id === new URLSearchParams(location.hash.split('?')[1] ?? '').get('template'),
  );
  if (oneTemplate) {
    // Drop the parameter so a reload doesn't open the template a second time.
    window.history.replaceState(window.history.state, '', `${location.pathname}${location.search}#/sql`);
    setTimeout(() => newTab(oneTemplate.sql, oneTemplate.title), 0);
  }

  const search = h('input', {
    type: 'search',
    placeholder: 'Search saved queries',
    'aria-label': 'Search saved queries',
    oninput: (/** @type {Event} */ e) => {
      const v = /** @type {HTMLInputElement} */ (e.target).value;
      void loadSaved(v ? { q: v } : {});
    },
  });

  // Open a shared link: #/sql?snippet=<id>
  const linked = new URLSearchParams(location.hash.split('?')[1] ?? '').get('snippet');
  if (linked) {
    try {
      const s = await api.get(`/admin/v1/sql/snippets/${encodeURIComponent(linked)}`);
      const existing = state.tabs.find((t) => t.snippetId === s.id);
      if (existing) state.active = existing.id;
      else {
        const id = crypto.randomUUID();
        state.tabs.push({ id, title: s.name, sql: s.sql, snippetId: s.id });
        state.active = id;
      }
    } catch (e) {
      reportError(e);
    }
  }
  editor.value = active().sql;
  renderTabs();
  void loadSaved();
  void loadSchema();

  return h(
    'div',
    null,
    pageHeader('SQL editor', null, 'Runs as the database owner. Every query is recorded in the audit log.'),
    h(
      'div',
      { class: 'sql-workspace' },
      h(
        'aside',
        { class: 'sql-side card', 'aria-label': 'Saved queries and schema' },
        h('h3', null, 'Saved queries'),
        search,
        savedList,
        h('h3', null, 'Schema'),
        schemaList,
      ),
      h(
        'div',
        { class: 'sql-main' },
        h(
          'div',
          { class: 'card sql-card' },
          tabBar,
          h('div', { class: 'editor-wrap' }, editor, suggest),
          h(
            'div',
            { class: 'toolbar' },
            h('button', { onclick: run }, icon('play'), 'Run'),
            h('label', { class: 'check' }, readOnly, h('span', null, 'Read-only (one statement)')),
            h('button', { class: 'secondary', onclick: saveQuery, title: shortcutLabel('save') }, 'Save'),
            h('button', { class: 'ghost', onclick: queryMenu, 'aria-label': 'Saved query options' }, '⋯'),
            h(
              'a',
              {
                class: 'button secondary',
                href: '#/database/~explain',
                // The link's own navigation would replace this hash with the bare href, losing the query.
                onclick: (/** @type {Event} */ e) => {
                  e.preventDefault();
                  location.hash = `#/database/~explain?${new URLSearchParams({ query: editor.value.trim().replace(/;\s*$/, '') })}`;
                },
              },
              'Explain',
            ),
            templates,
            h('button', { class: 'ghost', onclick: historyDialog }, 'History'),
            api.can('sql:read')
              ? h(
                  'a',
                  {
                    class: 'button ghost',
                    href: '#/assistant?mode=sql',
                    onclick: () => persist(),
                    title: 'Ask the assistant about this query',
                  },
                  'Ask AI',
                )
              : null,
            h('span', { class: 'spacer' }),
            status,
          ),
        ),
        output,
      ),
    ),
  );
}

/**
 * Destructive or table-wide statements (DROP, TRUNCATE, DELETE/UPDATE without WHERE, ...) are
 * shown with their warnings and need a confirmation; the check itself is advice, never a blocker.
 * @param {string} query
 */
export async function confirmRisky(query) {
  /** @type {{ risk: string; statements: { kind: string; risk: string; warnings: string[] }[] }} */
  let r;
  try {
    r = await api.post('/admin/v1/database/check', { sql: query });
  } catch {
    return true;
  }
  const risky = r.statements.filter((s) => s.risk !== 'safe' && s.warnings.length);
  if (!risky.length) return true;
  return confirmDialog(
    h(
      'div',
      null,
      h('p', null, r.risk === 'danger' ? 'This SQL can destroy data:' : 'This SQL needs care:'),
      h(
        'ul',
        null,
        risky.flatMap((s) =>
          s.warnings.map((w) =>
            h('li', { class: s.risk === 'danger' ? 'error-text' : 'warn-text' }, `${s.kind}: ${w}`),
          ),
        ),
      ),
      h('p', { class: 'muted' }, 'Tip: preview it first under Database → a change’s “Preview on a copy”.'),
    ),
    'Run anyway',
  );
}

/** A CSV cell; values that a spreadsheet would run as a formula are prefixed with '. @param {unknown} v */
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** @param {string} name @param {string} text @param {string} type */
export function saveFile(name, text, type) {
  const a = /** @type {HTMLAnchorElement} */ (h('a', { download: name }));
  a.href = URL.createObjectURL(new Blob([text], { type }));
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

const isNumber = (/** @type {unknown} */ v) => v !== null && v !== '' && Number.isFinite(Number(v));

/**
 * @param {{ command: string; row_count: number | null; columns: string[]; rows: unknown[][]; truncated?: boolean }} r
 * @param {number} [shown] how many rows are kept when there are more
 */
export function resultView(r, shown = 1000) {
  if (!r.columns.length) {
    return h(
      'div',
      { class: 'callout good' },
      `${r.command} completed`,
      r.row_count !== null ? ` · ${r.row_count} row${r.row_count === 1 ? '' : 's'}` : '',
    );
  }
  // Columns whose every value is a number can be charted.
  const numeric = r.columns.filter(
    (_, i) => r.rows.length > 0 && r.rows.every((row) => row[i] === null || isNumber(row[i])),
  );
  const chartArea = h('div', { class: 'result-chart' });
  const chart = () => {
    const labelSel = /** @type {HTMLSelectElement} */ (
      h(
        'select',
        { 'aria-label': 'Label column' },
        r.columns.map((c) => h('option', { value: c }, c)),
      )
    );
    const valueSel = /** @type {HTMLSelectElement} */ (
      h(
        'select',
        { 'aria-label': 'Value column' },
        numeric.map((c) => h('option', { value: c }, c)),
      )
    );
    const firstText = r.columns.find((c) => !numeric.includes(c));
    if (firstText) labelSel.value = firstText;
    const plot = h('div');
    const draw = () => {
      const li = r.columns.indexOf(labelSel.value);
      const vi = r.columns.indexOf(valueSel.value);
      const points = r.rows.slice(0, 60).map((row) => ({ label: String(row[li] ?? ''), value: Number(row[vi] ?? 0) }));
      replace(
        plot,
        barChart(`${valueSel.value} by ${labelSel.value}`, points, (n) => n.toLocaleString()),
      );
    };
    labelSel.addEventListener('change', draw);
    valueSel.addEventListener('change', draw);
    draw();
    replace(
      chartArea,
      h(
        'div',
        { class: 'toolbar' },
        h('small', null, 'Label'),
        labelSel,
        h('small', null, 'Value'),
        valueSel,
        r.rows.length > 60 ? h('small', { class: 'muted' }, 'first 60 rows') : null,
      ),
      plot,
    );
  };
  return h(
    'div',
    { class: 'result' },
    h(
      'p',
      { class: 'muted' },
      `${r.rows.length} row${r.rows.length === 1 ? '' : 's'}`,
      r.truncated ? ` (first ${shown} shown)` : '',
      ' ',
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () =>
            saveFile(
              'results.csv',
              [r.columns, ...r.rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n',
              'text/csv',
            ),
        },
        icon('download'),
        ' CSV',
      ),
      h(
        'button',
        {
          class: 'ghost small',
          onclick: () =>
            saveFile(
              'results.json',
              JSON.stringify(
                r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))),
                null,
                2,
              ),
              'application/json',
            ),
        },
        icon('download'),
        ' JSON',
      ),
      numeric.length ? h('button', { class: 'ghost small', onclick: chart }, icon('chart'), ' Chart') : null,
    ),
    chartArea,
    h(
      'div',
      { class: 'grid-wrap' },
      h(
        'table',
        { class: 'grid' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            r.columns.map((c) => h('th', null, c)),
          ),
        ),
        h(
          'tbody',
          null,
          r.rows.map((row) =>
            h(
              'tr',
              null,
              row.map((v) => h('td', null, cell(v))),
            ),
          ),
        ),
      ),
    ),
  );
}

/**
 * The gallery of SQL templates and quickstarts: search, filter by group, preview, then open.
 * @param {string} [only] a group to start on, e.g. "Quickstarts" (#/sql?templates=Quickstarts)
 * @returns {Promise<import('./sql-templates.js').SqlTemplate | undefined>}
 */
export function sqlTemplateGallery(only = '') {
  return dialog('Templates & quickstarts', (close) => {
    let group = SQL_TEMPLATE_GROUPS.find((g) => g.toLowerCase() === only.toLowerCase()) ?? '';
    let query = '';
    /** @type {import('./sql-templates.js').SqlTemplate | undefined} */
    let chosen;
    const grid = h('div', { class: 'template-grid', role: 'group', 'aria-label': 'Templates' });
    const preview = h('pre', { class: 'code-preview', 'aria-label': 'SQL' }, 'Pick a template to see its SQL.');
    const open = /** @type {HTMLButtonElement} */ (
      h('button', { type: 'submit', disabled: true }, 'Open in a new tab')
    );
    /** What this database server lacks for each template (extensions, preloaded libraries). */
    /** @type {Map<string, string>} */
    const unavailable = new Map();
    const why = (/** @type {import('./sql-templates.js').SqlTemplate} */ t) => unavailable.get(t.id) ?? null;
    const pick = (/** @type {import('./sql-templates.js').SqlTemplate} */ t) => {
      chosen = t;
      open.disabled = Boolean(why(t));
      replace(preview, t.sql);
      draw();
    };
    const draw = () => {
      const q = query.toLowerCase();
      const items = SQL_TEMPLATES.filter(
        (t) => (!group || t.group === group) && (!q || `${t.title} ${t.description}`.toLowerCase().includes(q)),
      );
      replace(
        grid,
        items.length
          ? items.map((t) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `template-card${t === chosen ? ' selected' : ''}${why(t) ? ' unavailable' : ''}`,
                  'aria-pressed': String(t === chosen),
                  'data-template': t.id,
                  onclick: () => pick(t),
                  ondblclick: () => {
                    if (!why(t)) close(t);
                  },
                },
                h('span', { class: 'tag' }, t.kind === 'quickstart' ? 'Quickstart' : t.group),
                h('strong', null, t.title),
                h('small', null, t.description),
                t.needs ? h('small', { class: 'muted' }, `Needs ${t.needs}`) : null,
                why(t) ? h('small', { class: 'template-unavailable' }, why(t)) : null,
              ),
            )
          : h('p', { class: 'muted' }, 'Nothing matches.'),
      );
    };
    const tabsEl = h(
      'div',
      { class: 'segmented', role: 'tablist' },
      ['', ...SQL_TEMPLATE_GROUPS].map((g) =>
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': String(g === group),
            onclick: (/** @type {Event} */ e) => {
              group = g;
              for (const b of /** @type {HTMLElement} */ (e.currentTarget).parentElement?.children ?? [])
                b.setAttribute('aria-selected', String(b === e.currentTarget));
              draw();
            },
          },
          g || 'All',
        ),
      ),
    );
    draw();
    // Mark what this server can't run; without the answer every template stays selectable.
    void api
      .get('/admin/v1/database/extensions')
      .then((/** @type {any} */ server) => {
        for (const t of SQL_TEMPLATES) {
          const reason = templateUnavailable(t, server);
          if (reason) unavailable.set(t.id, reason);
        }
        if (chosen) open.disabled = Boolean(why(chosen));
        draw();
      })
      .catch(() => {});
    return h(
      'form',
      {
        class: 'gallery',
        onsubmit: (/** @type {Event} */ e) => {
          e.preventDefault();
          if (chosen && !why(chosen)) close(chosen);
        },
      },
      h(
        'div',
        { class: 'gallery-tools' },
        h('input', {
          type: 'search',
          placeholder: 'Search templates',
          'aria-label': 'Search templates',
          oninput: (/** @type {Event} */ e) => {
            query = /** @type {HTMLInputElement} */ (e.target).value;
            draw();
          },
        }),
        tabsEl,
      ),
      grid,
      preview,
      h(
        'footer',
        null,
        h('button', { type: 'button', class: 'secondary', onclick: () => close(undefined) }, 'Cancel'),
        open,
      ),
    );
  });
}
