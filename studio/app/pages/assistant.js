// @ts-check
import { api } from '../api.js';
import { empty, h, icon, pageHeader, replace } from '../dom.js';
import { reportError } from '../main.js';
import { reviewChange } from './database.js';

/**
 * The database assistant (design 10): ask about the database, write and fix SQL, review security,
 * build and test row level security policies, design schema, document it, and make it faster.
 * Answers are grounded in the real database through read-only tools; changes come back as
 * proposals, reviewed and previewed before anything runs.
 */

const MODES = /** @type {const} */ ([
  ['assistant', 'Ask', 'Questions about the database: structure, data, performance, security.'],
  ['sql', 'SQL', 'Write, explain, fix and speed up SQL (uses the query in your SQL editor).'],
  ['security', 'Security review', 'Row level security, exposed tables, definer functions, grants.'],
  ['policies', 'Policy builder', 'Describe who may do what; get RLS policies proven by tests.'],
  ['schema', 'Schema design', 'Tables, keys, constraints and policies from a description.'],
  ['docs', 'Documentation', 'Descriptions of tables and columns, as COMMENT ON statements.'],
  ['optimize', 'Performance', 'Plans, indexes and maintenance for slow queries.'],
]);

const STORE = 'bauta.studio.assistant';

/** @param {string} key @param {any} fallback */
function loadJson(key, fallback) {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? '') ?? fallback;
  } catch {
    return fallback;
  }
}
/** @param {string} key @param {any} value */
function saveJson(key, value) {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode */
  }
}

/**
 * Markdown to DOM, without HTML parsing: fenced code, headings, lists, paragraphs, and inline
 * `code`, **bold** and _emphasis_. Model output is untrusted text, so nothing is ever innerHTML.
 * @param {string} md
 * @param {number} [shift] how many levels headings move down (# is h3 in chat)
 */
export function markdown(md, shift = 2) {
  const root = h('div', { class: 'md' });
  const lines = md.replace(/\r/g, '').split('\n');
  /** @type {HTMLElement | null} */
  let list = null;
  /** @type {string[]} */
  let para = [];
  const flushPara = () => {
    if (para.length) root.append(h('p', null, inline(para.join(' '))));
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^```(\w*)\s*$/.exec(line);
    if (fence) {
      flushPara();
      list = null;
      const code = [];
      for (i++; i < lines.length && !/^```\s*$/.test(lines[i]); i++) code.push(lines[i]);
      root.append(h('pre', { class: 'code', dataset: { lang: fence[1] || 'text' } }, code.join('\n')));
      continue;
    }
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    if (head) {
      flushPara();
      list = null;
      root.append(h(`h${Math.min(5, head[1].length + shift)}`, null, inline(head[2])));
      continue;
    }
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (item) {
      flushPara();
      if (!list) {
        list = h(/^\s*\d+\./.test(line) ? 'ol' : 'ul');
        root.append(list);
      }
      list.append(h('li', null, inline(item[1])));
      continue;
    }
    if (!line.trim()) {
      flushPara();
      list = null;
      continue;
    }
    list = null;
    para.push(line.trim());
  }
  flushPara();
  return root;
}

/** @param {string} text @returns {(string | HTMLElement)[]} */
function inline(text) {
  /** @type {(string | HTMLElement)[]} */
  const out = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|_([^_]+)_/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(h('code', null, m[1]));
    else if (m[2] !== undefined) out.push(h('strong', null, m[2]));
    else out.push(h('em', null, m[3]));
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The SQL in the active tab of the SQL editor (this browser). */
function editorSql() {
  try {
    const t = JSON.parse(localStorage.getItem('bauta.studio.sql.tabs') ?? '');
    return t.tabs.find((/** @type {any} */ x) => x.id === t.active)?.sql ?? '';
  } catch {
    return '';
  }
}

export async function assistantPage() {
  const info = await api.get('/admin/v1/ai');
  const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
  const mode = MODES.some(([id]) => id === q.get('mode')) ? /** @type {string} */ (q.get('mode')) : 'assistant';
  if (!info.enabled)
    return h(
      'div',
      null,
      pageHeader('Assistant', null, 'AI help for your database'),
      h(
        'section',
        { class: 'card' },
        h('h2', null, 'The assistant is not set up'),
        h('p', null, 'Set AI_API_KEY (an Anthropic API key) on the server to turn it on. Optionally:'),
        h(
          'ul',
          null,
          h(
            'li',
            null,
            h('code', null, 'AI_MODEL'),
            ' (default claude-opus-5-5) and ',
            h('code', null, 'AI_EFFORT'),
            ' (low to max; default medium)',
          ),
          h(
            'li',
            null,
            h('code', null, 'AI_ALLOW_DATA=true'),
            ' lets it read row values in query results; by default it sees the schema, plans and counts only',
          ),
        ),
        h(
          'p',
          { class: 'muted' },
          'The schema and your questions are sent to the model provider. The assistant can’t change the database: it proposes SQL that you review and run.',
        ),
      ),
    );

  const state = loadJson(
    STORE,
    /** @type {Record<string, { role: string; content: string; proposals?: any[]; tools?: any[] }[]>} */ ({}),
  );
  const thread = state[mode] ?? [];
  const log = h('div', { class: 'chat-log', 'aria-live': 'polite' });
  const input = /** @type {HTMLTextAreaElement} */ (
    h('textarea', {
      rows: 3,
      'aria-label': 'Message',
      placeholder:
        mode === 'policies'
          ? 'e.g. Users can read and edit their own notes; team members can read their team’s notes; nobody signed out sees anything.'
          : mode === 'schema'
            ? 'e.g. Projects with members and roles, tasks with assignees and due dates.'
            : 'Ask about your database…',
    })
  );
  const useSql = /** @type {HTMLInputElement} */ (
    h('input', { type: 'checkbox', checked: mode === 'sql' || mode === 'optimize' })
  );
  const sendBtn = h('button', { type: 'submit' }, 'Send');

  const draw = () => {
    replace(
      log,
      thread.length
        ? thread.map((m) =>
            h(
              'div',
              { class: ['chat-msg', m.role] },
              m.role === 'user' ? h('p', null, m.content) : markdown(m.content),
              (m.proposals ?? []).map((/** @type {any} */ p) =>
                h(
                  'div',
                  { class: 'proposal card' },
                  h(
                    'div',
                    { class: 'row-between' },
                    h('strong', null, p.title),
                    api.can('sql:write')
                      ? h('button', { class: 'small', onclick: () => reviewChange(p.title, p.sql) }, 'Review & run…')
                      : null,
                  ),
                  h('p', { class: 'muted' }, p.explanation),
                  h('pre', { class: 'code' }, p.sql),
                ),
              ),
              m.tools?.length
                ? h(
                    'details',
                    { class: 'fine' },
                    h('summary', null, `${m.tools.length} step${m.tools.length === 1 ? '' : 's'}`),
                    h(
                      'ul',
                      null,
                      m.tools.map((/** @type {any} */ t) =>
                        h(
                          'li',
                          { class: t.is_error ? 'warn-text' : '' },
                          h('code', null, t.name),
                          t.summary ? ` ${t.summary}` : '',
                        ),
                      ),
                    ),
                  )
                : null,
            ),
          )
        : empty(MODES.find(([id]) => id === mode)?.[2] ?? ''),
    );
    log.scrollTop = log.scrollHeight;
  };

  const send = async (/** @type {Event} */ e) => {
    e.preventDefault();
    const content = input.value.trim();
    if (!content) return;
    thread.push({ role: 'user', content });
    input.value = '';
    draw();
    sendBtn.setAttribute('disabled', '');
    log.append(h('div', { class: 'chat-msg assistant loading' }, 'Looking at your database…'));
    try {
      const r = await api.post('/admin/v1/ai/chat', {
        mode,
        messages: thread.map((m) => ({ role: m.role, content: m.content })).slice(-30),
        context: useSql.checked ? { sql: editorSql() || undefined } : {},
      });
      thread.push({ role: 'assistant', content: r.reply || '_No answer._', proposals: r.proposals, tools: r.tools });
    } catch (err) {
      thread.pop();
      input.value = content;
      reportError(err);
    } finally {
      sendBtn.removeAttribute('disabled');
      state[mode] = thread;
      saveJson(STORE, state);
      draw();
    }
  };

  draw();
  return h(
    'div',
    null,
    pageHeader(
      'Assistant',
      null,
      `AI help grounded in your database · ${info.model}${info.allow_data ? '' : ' · sees structure and counts, not row values'}`,
    ),
    h(
      'nav',
      { class: 'tabs', 'aria-label': 'Assistant modes' },
      MODES.map(([id, label]) =>
        h(
          'a',
          {
            href: `#/assistant?mode=${id}`,
            class: id === mode ? 'active' : '',
            'aria-current': id === mode ? 'page' : undefined,
            title: MODES.find((x) => x[0] === id)?.[2],
          },
          label,
        ),
      ),
    ),
    h(
      'section',
      { class: 'card chat' },
      log,
      h(
        'form',
        { class: 'chat-input', onsubmit: send },
        input,
        h(
          'div',
          { class: 'toolbar' },
          sendBtn,
          h('label', { class: 'check' }, useSql, h('span', null, 'Include the query in my SQL editor')),
          h('span', { class: 'spacer' }),
          h(
            'button',
            {
              type: 'button',
              class: 'ghost small',
              onclick: () => {
                thread.length = 0;
                state[mode] = thread;
                saveJson(STORE, state);
                draw();
              },
            },
            icon('trash'),
            ' New conversation',
          ),
        ),
      ),
      h(
        'p',
        { class: 'fine muted' },
        'The assistant reads your schema and statistics and runs read-only queries. It never changes the database: review its proposals before running them.',
      ),
    ),
  );
}
