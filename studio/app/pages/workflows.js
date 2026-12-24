// @ts-check
import { api } from '../api.js';
import { confirmDialog, empty, formDialog, h, icon, pageHeader, toast, when } from '../dom.js';
import { refresh, reportError } from '../main.js';

/**
 * Workflows (transformation plan, phase E3): a trigger and ordered steps, with each run's history.
 */

const STATUS_TONE = /** @type {Record<string, string>} */ ({
  succeeded: 'good',
  failed: 'bad',
  running: 'warn',
  pending: '',
});

/** @param {any} t */
function triggerLabel(t) {
  if (t.type === 'schedule') return `Every ${t.cron}`;
  if (t.type === 'database') return `${t.events.join(', ')} on ${t.table}`;
  if (t.type === 'queue') return `Each message in ${t.queue}`;
  return 'Run by hand or through the API';
}
/** @param {any} s */
function stepLabel(s) {
  if (s.type === 'function') return `Edge Function ${s.function}`;
  if (s.type === 'sql') return 'SQL';
  if (s.type === 'http') return `POST ${new URL(s.url).host}`;
  return `Queue ${s.queue}`;
}
const STEP_ICON = /** @type {Record<string, any>} */ ({
  function: 'bolt',
  sql: 'code',
  http: 'link',
  queue: 'list',
});

/** The pipeline: trigger → step → step. @param {any} w */
function pipeline(w) {
  return h(
    'ol',
    { class: 'pipeline' },
    h(
      'li',
      { class: 'pipe-node trigger' },
      h('span', { class: 'muted fine' }, 'When'),
      h('strong', null, triggerLabel(w.trigger)),
    ),
    w.steps.map((/** @type {any} */ s) =>
      h(
        'li',
        { class: 'pipe-node' },
        h('span', { class: 'muted fine' }, icon(STEP_ICON[s.type] ?? 'zap'), s.name),
        h('strong', null, stepLabel(s)),
      ),
    ),
  );
}

const EXAMPLE = JSON.stringify(
  [
    { name: 'record', type: 'sql', query: "INSERT INTO public.events (payload) VALUES ($1::jsonb -> 'input')" },
    { name: 'notify', type: 'function', function: 'send-email' },
  ],
  null,
  2,
);

/** @param {any} [w] */
async function editWorkflow(w) {
  const t = w?.trigger ?? { type: 'manual' };
  const v = await formDialog(
    w ? `Edit ${w.name}` : 'New workflow',
    [
      ...(w ? [] : [{ name: 'name', label: 'Name', required: true, placeholder: 'ship-order' }]),
      { name: 'description', label: 'Description', value: w?.description ?? '' },
      {
        name: 'trigger',
        label: 'Trigger',
        type: 'select',
        options: ['manual', 'schedule', 'database', 'queue'],
        value: t.type,
      },
      {
        name: 'target',
        label: 'Schedule, table or queue',
        hint: 'A cron expression (0 3 * * *), a table (orders) or a queue name. Empty for manual.',
        value: t.cron ?? t.table ?? t.queue ?? '',
      },
      {
        name: 'events',
        label: 'Table events',
        hint: 'For a table: INSERT, UPDATE, DELETE',
        value: (t.events ?? ['INSERT']).join(', '),
      },
      {
        name: 'steps',
        label: 'Steps (JSON)',
        type: 'textarea',
        hint: 'Each step gets {trigger, input, previous, steps}: SQL as $1, functions, HTTP and queues as the body.',
        value: w ? JSON.stringify(w.steps, null, 2) : EXAMPLE,
      },
      {
        name: 'max_attempts',
        label: 'Attempts before a run fails',
        type: 'number',
        value: String(w?.max_attempts ?? 3),
      },
    ],
    w ? 'Save' : 'Create workflow',
    {
      validate: (x) => {
        try {
          const s = JSON.parse(x.steps);
          if (!Array.isArray(s) || !s.length) return 'Steps must be a list with at least one step.';
        } catch {
          return 'Steps are not valid JSON.';
        }
        if (x.trigger !== 'manual' && !String(x.target).trim()) return 'Enter the schedule, table or queue.';
        return undefined;
      },
    },
  );
  if (!v) return;
  const target = String(v.target).trim();
  /** @type {any} */
  const trigger =
    v.trigger === 'schedule'
      ? { type: 'schedule', cron: target }
      : v.trigger === 'database'
        ? {
            type: 'database',
            table: target,
            events: String(v.events)
              .split(/[\s,]+/)
              .filter(Boolean),
          }
        : v.trigger === 'queue'
          ? { type: 'queue', queue: target }
          : { type: 'manual' };
  const body = {
    description: v.description,
    trigger,
    steps: JSON.parse(v.steps),
    max_attempts: Number(v.max_attempts) || 3,
  };
  try {
    if (w) await api.patch(`/admin/v1/workflows/${w.id}`, body);
    else await api.post('/admin/v1/workflows', { name: v.name, ...body });
    toast(w ? 'Saved' : 'Workflow created');
    if (!w) location.hash = `#/workflows/${v.name}`;
    else await refresh();
  } catch (e) {
    reportError(e);
  }
}

/** @param {any} w */
async function runNow(w) {
  const v = await formDialog(
    `Run ${w.name}`,
    [{ name: 'input', label: 'Input (JSON)', type: 'textarea', value: '{}' }],
    'Run',
    {
      validate: (x) => {
        try {
          JSON.parse(x.input || 'null');
        } catch {
          return 'The input is not valid JSON.';
        }
        return undefined;
      },
    },
  );
  if (!v) return;
  try {
    await api.post(`/admin/v1/workflows/${w.id}/run`, { input: JSON.parse(v.input || 'null') });
    toast('Run started');
    setTimeout(() => void refresh(), 1500);
  } catch (e) {
    reportError(e);
  }
}

export async function workflowsPage() {
  const { workflows } = await api.get('/admin/v1/workflows');
  const write = api.can('functions:write');
  if (write && new URLSearchParams(location.hash.split('?')[1] ?? '').get('new') === 'true') {
    window.history.replaceState(window.history.state, '', `${location.pathname}${location.search}#/workflows`);
    setTimeout(() => void editWorkflow(), 0);
  }
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      'Workflows',
      write ? h('button', { onclick: () => void editWorkflow() }, icon('plus'), 'New workflow') : null,
      [
        'Tie a trigger (by hand, a schedule, a table change or a queue message) to steps: ',
        h('a', { href: '#/functions' }, 'Edge Functions'),
        ', SQL, HTTP calls and ',
        h('a', { href: '#/database/~queues' }, 'queue'),
        ' messages. Every run keeps the result of each step; a failed run is tried again from the step that failed.',
      ],
    ),
    workflows.length
      ? h(
          'div',
          { class: 'workflow-list' },
          workflows.map((/** @type {any} */ w) =>
            h(
              'section',
              { class: ['card', 'workflow-card', !w.enabled && 'muted'] },
              h(
                'div',
                { class: 'row spread' },
                h(
                  'div',
                  null,
                  h(
                    'h2',
                    null,
                    h('a', { href: `#/workflows/${w.name}` }, w.name),
                    w.enabled ? null : h('span', { class: 'badge' }, 'Off'),
                  ),
                  w.description ? h('p', { class: 'muted' }, w.description) : null,
                ),
                h(
                  'div',
                  { class: 'row' },
                  w.last_run
                    ? h(
                        'span',
                        { class: ['badge', STATUS_TONE[w.last_run.status]] },
                        `Last run ${w.last_run.status} · ${when(w.last_run.created_at)}`,
                      )
                    : h('span', { class: 'muted' }, 'No runs yet'),
                  write
                    ? h('button', { class: 'secondary small', onclick: () => void runNow(w) }, icon('play'), 'Run')
                    : null,
                ),
              ),
              pipeline(w),
              w.day
                ? h(
                    'p',
                    { class: 'muted fine' },
                    'Last 24 hours: ',
                    Object.entries(w.day)
                      .map(([k, n]) => `${n} ${k}`)
                      .join(', '),
                  )
                : null,
            ),
          ),
        )
      : empty('No workflows yet. A workflow runs its steps whenever its trigger fires.'),
  );
}

/** @param {any} r */
function runRow(r, w) {
  const steps = h(
    'td',
    null,
    h(
      'div',
      { class: 'run-steps' },
      w.steps.map((/** @type {any} */ s) => {
        const res = r.steps.find((/** @type {any} */ x) => x.name === s.name);
        return h(
          'span',
          {
            class: ['badge', res ? STATUS_TONE[res.status] : ''],
            title: res?.error ?? (res ? `${res.ms} ms` : 'not run'),
          },
          s.name,
        );
      }),
    ),
  );
  const detail = h(
    'tr',
    { class: 'run-detail', hidden: true },
    h(
      'td',
      { colspan: 5 },
      r.error ? h('p', { class: 'callout bad' }, r.error) : null,
      r.steps.map((/** @type {any} */ x) =>
        h(
          'div',
          { class: 'run-step' },
          h('strong', null, x.name),
          ' ',
          h('span', { class: ['badge', STATUS_TONE[x.status]] }, x.status),
          h('span', { class: 'muted' }, ` ${x.ms} ms`),
          h('pre', { class: 'code' }, x.error ?? JSON.stringify(x.output, null, 2)),
        ),
      ),
    ),
  );
  const row = h(
    'tr',
    { class: 'clickable', onclick: () => (detail.hidden = !detail.hidden) },
    h('td', null, when(r.created_at)),
    h('td', null, r.trigger),
    h(
      'td',
      null,
      h('span', { class: ['badge', STATUS_TONE[r.status]] }, r.status),
      r.attempt > 1 ? h('span', { class: 'muted fine' }, ` attempt ${r.attempt}`) : null,
    ),
    steps,
    h(
      'td',
      null,
      r.status === 'failed' && api.can('functions:write')
        ? h(
            'button',
            {
              class: 'ghost small',
              onclick: async (/** @type {Event} */ e) => {
                e.stopPropagation();
                try {
                  await api.post(`/admin/v1/workflows/runs/${r.id}/retry`);
                  toast('Trying again from the failed step');
                  setTimeout(() => void refresh(), 1500);
                } catch (err) {
                  reportError(err);
                }
              },
            },
            'Try again',
          )
        : null,
    ),
  );
  return [row, detail];
}

/** @param {string[]} params */
export async function workflowPage(params) {
  const w = await api.get(`/admin/v1/workflows/${encodeURIComponent(params[0])}`);
  const write = api.can('functions:write');
  return h(
    'div',
    { class: 'page' },
    pageHeader(
      w.name,
      write
        ? h(
            'div',
            { class: 'toolbar' },
            h('button', { onclick: () => void runNow(w) }, icon('play'), 'Run'),
            h('button', { class: 'secondary', onclick: () => void editWorkflow(w) }, 'Edit'),
            h(
              'button',
              {
                class: 'secondary',
                onclick: async () => {
                  try {
                    await api.patch(`/admin/v1/workflows/${w.id}`, { enabled: !w.enabled });
                    await refresh();
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              w.enabled ? 'Turn off' : 'Turn on',
            ),
            h(
              'button',
              {
                class: 'ghost',
                onclick: async () => {
                  if (!(await confirmDialog(`Delete ${w.name} and its run history?`, 'Delete'))) return;
                  try {
                    await api.del(`/admin/v1/workflows/${w.id}`);
                    location.hash = '#/workflows';
                  } catch (e) {
                    reportError(e);
                  }
                },
              },
              'Delete',
            ),
          )
        : null,
      w.description || `${w.enabled ? 'On' : 'Off'} · up to ${w.max_attempts} attempts per run`,
    ),
    h('section', { class: 'card' }, pipeline(w)),
    h(
      'section',
      { class: 'card' },
      h('h2', null, 'Runs'),
      w.runs.length
        ? h(
            'table',
            { class: 'grid' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Started', 'Trigger', 'Status', 'Steps', ''].map((x) => h('th', null, x)),
              ),
            ),
            h(
              'tbody',
              null,
              w.runs.flatMap((/** @type {any} */ r) => runRow(r, w)),
            ),
          )
        : empty('No runs yet.'),
    ),
  );
}
