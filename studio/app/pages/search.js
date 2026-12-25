// @ts-check
/**
 * Database → Semantic search (M6.16): search indexes on a table's text column, kept up to date by
 * the embedding queue, and a box to try a search (docs/database.md#semantic-search).
 */
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, replace, stat, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';
import { badge, code, grid } from './database.js';

const TEXT = /^(text|character varying|varchar|character|char|citext|json|jsonb)/;
const CONFIGS = ['simple', 'norwegian', 'english', 'swedish', 'danish', 'finnish', 'german', 'dutch'];

export async function searchTab() {
  const [s, schema] = await Promise.all([
    api.get('/admin/v1/embeddings'),
    api.get('/admin/v1/schema').catch(() => ({ tables: [] })),
  ]);
  const write = api.can('sql:write');
  /** @type {{ table: string, column: string }[]} */
  const choices = [];
  for (const t of schema.tables ?? [])
    if (t.kind === 'table' && (t.primary_key ?? []).length > 0)
      for (const c of t.columns) if (TEXT.test(c.type)) choices.push({ table: t.name, column: c.name });

  const create = async () => {
    if (!choices.length) return toast('No table has a text column and a primary key.', 'error');
    const v = await formDialog(
      'New search index',
      [
        {
          name: 'target',
          label: 'Table and text column',
          type: 'select',
          options: choices.map((c) => `${c.table}.${c.column}`),
        },
        {
          name: 'name',
          label: 'Index name (used in /search/v1/<name>)',
          required: true,
          value: choices[0].table,
          placeholder: 'articles',
        },
        {
          name: 'text_search_config',
          label: 'Language for word matching',
          type: 'select',
          options: CONFIGS,
          value: 'simple',
          hint: 'simple matches words as written; a language adds stemming (bilene finds bil).',
        },
        {
          name: 'min_similarity',
          label: 'Close-match threshold (0 to 1)',
          type: 'number',
          step: '0.01',
          value: String(s.service.min_similarity),
          hint: 'Rows less similar than this to the search are left out; rows that contain the words still count. Raise it if unrelated rows come back.',
        },
      ],
      'Create and embed rows',
      {
        intro:
          'Every row of the column gets a vector from the local model. New and changed rows are queued as they are written; deleted rows lose their vector.',
        validate: (o) =>
          /^[a-z][a-z0-9_]{0,47}$/.test(o.name)
            ? undefined
            : 'Use lower-case letters, digits and underscores, starting with a letter.',
      },
    );
    if (!v) return;
    const [table, column] = String(v.target).split('.');
    try {
      const r = await api.post('/admin/v1/embeddings', {
        name: v.name,
        table,
        column,
        text_search_config: v.text_search_config,
        min_similarity: Number(v.min_similarity),
      });
      toast(`Search index ${r.name} created; ${r.queued} rows queued.`);
      refresh();
    } catch (e) {
      reportError(e);
    }
  };

  /** @param {any} ix */
  const tryIt = (ix) => {
    const out = h('div', { class: 'search-results' });
    const input = /** @type {HTMLInputElement} */ (
      h('input', { type: 'search', placeholder: 'Search by meaning, in any language', 'aria-label': 'Search text' })
    );
    const run = async (/** @type {Event} */ e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      try {
        const r = await api.post(`/admin/v1/embeddings/${ix.id}/search`, { query: input.value, limit: 10 });
        replace(
          out,
          r.semantic
            ? null
            : h('p', { class: 'callout warn' }, `Words only: ${r.reason ?? 'the model could not be reached'}.`),
          r.results.length
            ? grid(
                ['Score', 'Similarity', 'By meaning', 'By words', ix.key_columns.join(', '), ix.column],
                r.results.map((/** @type {any} */ x) => [
                  x.score.toFixed(4),
                  x.similarity === null ? '—' : x.similarity.toFixed(3),
                  x.semantic_rank ?? '—',
                  x.text_rank ?? '—',
                  code(x.key),
                  String(x.row[ix.column] ?? '').slice(0, 160),
                ]),
              )
            : empty('Nothing matched.'),
        );
      } catch (err) {
        reportError(err);
      }
    };
    return h(
      'form',
      { class: 'search-try', onsubmit: run },
      h('div', { class: 'row' }, input, h('button', { type: 'submit', class: 'secondary small' }, 'Search')),
      out,
    );
  };

  /** @param {any} ix */
  const card = (ix) =>
    h(
      'section',
      { class: 'card', 'data-index': ix.name },
      h(
        'div',
        { class: 'card-head' },
        h('h3', null, ix.name),
        ix.last_error ? badge('retrying', 'warn') : ix.queued ? badge('embedding', '') : badge('up to date', 'good'),
      ),
      h(
        'p',
        { class: 'muted' },
        code(`${ix.schema}.${ix.table}.${ix.column}`),
        ` · words: ${ix.text_search_config} · ${ix.model} (${ix.dimensions}) · close match ≥ ${ix.min_similarity} · ${
          ix.vector_search === 'hnsw'
            ? 'HNSW index (pgvector)'
            : 'exact vector scan (install pgvector for large tables)'
        } · created ${when(ix.created_at)}`,
      ),
      h(
        'div',
        { class: 'stats' },
        stat('Rows with a vector', ix.embedded),
        stat('Queued', ix.queued, ix.queued ? 'warn' : ''),
        stat('Retrying', ix.retrying, ix.retrying ? 'bad' : ''),
      ),
      ix.last_error ? h('p', { class: 'callout warn' }, `Last error: ${ix.last_error}`) : null,
      h('p', { class: 'fine' }, 'API: ', code(`POST /search/v1/${ix.name} {"query": "…"}`)),
      tryIt(ix),
      write
        ? h(
            'div',
            { class: 'row' },
            h(
              'button',
              {
                class: 'ghost small',
                onclick: async () => {
                  const v = await formDialog(
                    `Close-match threshold for ${ix.name}`,
                    [
                      {
                        name: 'min_similarity',
                        label: 'Threshold (0 to 1)',
                        type: 'number',
                        step: '0.01',
                        value: String(ix.min_similarity),
                        hint: 'Try a few searches above to see the similarity of good and poor matches.',
                      },
                    ],
                    'Save',
                  );
                  if (!v) return;
                  try {
                    await api.patch(`/admin/v1/embeddings/${ix.id}`, { min_similarity: Number(v.min_similarity) });
                    toast('Threshold saved.');
                    refresh();
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              'Change threshold',
            ),
            h(
              'button',
              {
                class: 'ghost small',
                onclick: async () => {
                  try {
                    const r = await api.post(`/admin/v1/embeddings/${ix.id}/reembed`, {});
                    toast(`${r.queued} rows queued again.`);
                    refresh();
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              'Embed all again',
            ),
            h(
              'button',
              {
                class: 'ghost small danger',
                onclick: async () => {
                  if (
                    !(await confirmDialog(
                      `Delete the search index ${ix.name}? Its vectors and trigger are removed; the table and its rows stay.`,
                    ))
                  )
                    return;
                  try {
                    await api.del(`/admin/v1/embeddings/${ix.id}`);
                    toast(`Search index ${ix.name} deleted.`);
                    refresh();
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              'Delete index',
            ),
          )
        : null,
    );

  return h(
    'div',
    { class: 'stack' },
    s.service.configured
      ? h(
          'p',
          { class: s.service.last_error ? 'callout warn' : 'callout' },
          `Model: ${s.service.model} (${s.service.dimensions} dimensions), on this server.`,
          s.service.last_error ? ` Last problem: ${s.service.last_error}` : '',
        )
      : h(
          'div',
          { class: 'callout' },
          h(
            'p',
            null,
            'No embedding model is set up. Search indexes still queue rows, and search uses word matching until a model is added.',
          ),
          h(
            'p',
            { class: 'fine' },
            'On a server made with bauta deploy init, run it again with --embeddings, or set EMBEDDINGS_URL.',
          ),
        ),
    write
      ? h('div', { class: 'row' }, h('button', { class: 'primary small', onclick: create }, 'New search index'))
      : null,
    s.indexes.length ? s.indexes.map(card) : empty('No search indexes yet.'),
  );
}
