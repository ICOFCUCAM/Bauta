// @ts-check
/**
 * Projects (items 488, 503, 526, 460). Several BautaBase projects can run on one server, each with its
 * own BautaBase, database, members and secrets. This project learns about the others only from the
 * deployment's project list (names, domains, versions), which `bauta deploy add-project` mounts
 * read-only. Switching opens the other project's Studio, where you sign in with that project's own
 * account: nothing signed in here carries over. Creating and deleting projects run Docker on the
 * server, so Studio gives the exact `bauta deploy` command; a web request never runs it.
 */
import { api } from '../api.js';
import { copyText, dialog, h, icon, pageHeader, replace } from '../dom.js';

/**
 * @typedef {{ name: string; domain: string; url: string; studio_url: string; registered_version: string | null;
 *   version: string | null; status: 'up' | 'not_ready' | 'unreachable'; current: boolean }} ListedProject
 * @typedef {{ configured: boolean; error: string | null; updated_at: string | null; current: string | null;
 *   projects: ListedProject[] }} ProjectList
 */

const NAME_RE = /^[a-z][a-z0-9-]{1,29}$/;
const RESERVED = ['main', 'edge', 'caddy', 'db', 'bauta', 'projects'];
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MEMORY_RE = /^\d+(\.\d+)?[mg]$/i;

/** @type {Promise<ProjectList> | null} */
let cached = null;
/** The deployment's project list (once per page load; the shell and pages share it). */
export function projectList(fresh = false) {
  if (fresh || !cached) cached = api.get('/admin/v1/projects').catch(() => ((cached = null), null));
  return /** @type {Promise<ProjectList | null>} */ (cached);
}

const STATUS = {
  up: ['Running', 'good'],
  not_ready: ['Starting or not ready', 'warn'],
  unreachable: ['Not reachable', 'bad'],
};

/** A code block with a copy button. @param {string} label @param {string} text */
export function commandBlock(label, text) {
  return h(
    'div',
    { class: 'code-block' },
    h(
      'div',
      { class: 'row-between' },
      h('small', { class: 'muted' }, label),
      h(
        'button',
        { type: 'button', class: 'ghost small', onclick: () => void copyText(text, 'Command copied') },
        icon('copy'),
        ' Copy',
      ),
    ),
    h('pre', { class: 'code', 'data-command': '' }, text),
  );
}

/** Quote a value for a POSIX shell when it needs it. @param {string} v */
const sh = (v) => (/^[A-Za-z0-9._:/@=+-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);

/**
 * The `bauta deploy add-project` command for the given fields, or the problems with them.
 * @param {{ name: string; domain: string; siteUrl: string; memory: string; dbMemory: string; pitr: boolean;
 *   unlisted: boolean; dir: string }} f
 * @param {string[]} taken project names already used
 */
export function addProjectCommand(f, taken = []) {
  /** @type {string[]} */
  const problems = [];
  const name = f.name.trim().toLowerCase();
  const domain = f.domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!NAME_RE.test(name) || RESERVED.includes(name))
    problems.push('Name: 2-30 lowercase letters, digits and dashes, starting with a letter (not a reserved name).');
  else if (taken.includes(name)) problems.push(`Name: ${name} is already a project.`);
  if (!DOMAIN_RE.test(domain)) problems.push('Domain: a domain name such as api.example.com.');
  if (f.siteUrl.trim() && !/^https:\/\/\S+$/.test(f.siteUrl.trim())) problems.push('Site URL starts with https://.');
  for (const [label, v] of [
    ['App memory', f.memory],
    ['Database memory', f.dbMemory],
  ])
    if (v.trim() && !MEMORY_RE.test(v.trim())) problems.push(`${label}: a size such as 512m or 2g.`);
  const parts = ['bauta deploy add-project', sh(name || '<name>'), '--domain', sh(domain || '<domain>')];
  if (f.siteUrl.trim()) parts.push('--site-url', sh(f.siteUrl.trim()));
  if (f.memory.trim()) parts.push('--memory', sh(f.memory.trim()));
  if (f.dbMemory.trim()) parts.push('--db-memory', sh(f.dbMemory.trim()));
  if (f.pitr) parts.push('--pitr');
  if (f.unlisted) parts.push('--unlisted');
  parts.push('--dir', sh(f.dir.trim() || 'deploy'));
  return { command: parts.join(' '), problems, name, domain };
}

/** The exact `remove-project` command. @param {string} name @param {string} [dir] */
export const removeProjectCommand = (name, dir = 'deploy') =>
  `bauta deploy remove-project ${sh(name)} --dir ${sh(dir)} --yes --confirm-name ${sh(name)}`;

/** Open another project's Studio (a plain navigation: you sign in there). @param {ListedProject} p */
const projectHref = (p) => (p.current ? '#/' : p.studio_url);

export async function projectsPage() {
  const list = await projectList(true);
  const taken = list?.projects.map((p) => p.name) ?? [];
  const projects = list?.configured ? list.projects : [];
  const grid = h('div', { class: 'project-grid', 'data-card': 'projects' });
  const search = /** @type {HTMLInputElement} */ (
    h('input', {
      type: 'search',
      class: 'project-search',
      placeholder: 'Search for a project',
      'aria-label': 'Search for a project',
    })
  );
  const add = () => void newProjectDialog(taken);
  const draw = () => {
    const term = search.value.trim().toLowerCase();
    const shown = projects.filter((p) => !term || p.name.includes(term) || p.domain.includes(term));
    replace(
      grid,
      list?.configured
        ? shown.map(projectCard)
        : h(
            'div',
            { class: 'project-card current', 'data-project': '' },
            h(
              'div',
              { class: 'project-card-top' },
              h('strong', null, location.hostname),
              h('span', { class: 'badge accent' }, 'This project'),
            ),
            h('span', { class: 'project-status', 'data-tone': 'good' }, 'Running'),
            h(
              'p',
              { class: 'muted' },
              'This server runs one project. Add another and every project on the server shows here.',
            ),
          ),
      term && !shown.length ? h('p', { class: 'muted' }, `No project matches “${search.value.trim()}”.`) : null,
      h(
        'button',
        { type: 'button', class: 'project-card project-new', onclick: add, 'data-action': 'new-project' },
        icon('plus'),
        h('span', null, 'New project'),
      ),
    );
  };
  search.addEventListener('input', draw);
  draw();
  return h(
    'div',
    { class: 'stack' },
    pageHeader(
      'Projects',
      [
        projects.length > 3 ? search : null,
        h('button', { class: 'primary', onclick: add }, icon('plus'), ' New project'),
      ],
      'Each project has its own database, members and secrets. Opening another one signs you in there.',
    ),
    list?.error
      ? h(
          'p',
          { class: 'callout warn' },
          'The deployment’s project list could not be read. Run bauta deploy projects on the server to rewrite it.',
        )
      : null,
    grid,
    h(
      'p',
      { class: 'muted fine' },
      list?.configured && list.updated_at ? `List updated ${new Date(list.updated_at).toLocaleString()}. ` : '',
      'To delete a project, run ',
      h('code', null, 'bauta deploy remove-project'),
      ' on the server: it takes a final backup first. ',
      h('a', { href: '#/settings' }, 'Settings → General'),
      ' has the exact command.',
    ),
  );
}

/** One project as a card; the whole card opens it. @param {ListedProject} p */
function projectCard(p) {
  const [label, tone] = STATUS[p.status] ?? [p.status, 'warn'];
  const version = p.version ?? p.registered_version;
  return h(
    'a',
    {
      class: ['project-card', p.current && 'current'],
      href: projectHref(p),
      rel: p.current ? null : 'noopener',
      'data-project': p.name,
      'data-switch': p.current ? null : p.name,
    },
    h(
      'div',
      { class: 'project-card-top' },
      h('strong', null, p.name),
      p.current ? h('span', { class: 'badge accent' }, 'This project') : icon('external'),
    ),
    h('span', { class: 'project-domain' }, p.domain),
    h(
      'div',
      { class: 'project-card-foot' },
      h('span', { class: 'project-status', 'data-tone': tone }, label),
      version ? h('small', { class: 'muted' }, `v${version}`) : null,
    ),
  );
}

/**
 * New project (item 526): name and domain, everything else folded. Studio never runs Docker, so the
 * dialog ends in the exact `bauta deploy add-project` command to run on the server.
 * @param {string[]} taken
 */
function newProjectDialog(taken) {
  return dialog('New project', (close) => {
    const input = (/** @type {string} */ label, /** @type {string} */ placeholder) =>
      /** @type {HTMLInputElement} */ (
        h('input', { type: 'text', placeholder, 'aria-label': label, autocomplete: 'off' })
      );
    const name = input('Name', 'shop');
    const domain = input('Domain', 'api.shop.example.com');
    const siteUrl = input('Site URL', 'https://shop.example.com');
    const memory = input('App memory', '1g');
    const dbMemory = input('Database memory', '1g');
    const dir = input('Deployment folder', 'deploy');
    const pitr = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
    const unlisted = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
    const out = h('div', { class: 'stack', 'data-part': 'add-project-command' });
    let command = '';
    const copy = /** @type {HTMLButtonElement} */ (
      h(
        'button',
        { type: 'button', class: 'primary', onclick: () => void copyText(command, 'Command copied') },
        icon('copy'),
        ' Copy command',
      )
    );
    const update = () => {
      const r = addProjectCommand(
        {
          name: name.value,
          domain: domain.value,
          siteUrl: siteUrl.value,
          memory: memory.value,
          dbMemory: dbMemory.value,
          pitr: pitr.checked,
          unlisted: unlisted.checked,
          dir: dir.value,
        },
        taken,
      );
      command = r.command;
      copy.disabled = r.problems.length > 0;
      replace(
        out,
        r.problems.length && (name.value || domain.value)
          ? h(
              'ul',
              { class: 'callout warn' },
              r.problems.map((p) => h('li', null, p)),
            )
          : null,
        h('pre', { class: 'code', 'data-command': '' }, r.command),
        h(
          'ol',
          { class: 'steps' },
          h('li', null, `Point ${r.domain || 'the domain'} at this server (a DNS A/AAAA record).`),
          h(
            'li',
            null,
            'Run the command on the server, in the folder that holds the deployment, and reload Caddy as it says.',
          ),
          h(
            'li',
            null,
            'Start it with ',
            h(
              'code',
              null,
              `cd ${dir.value.trim() || 'deploy'}/projects/${r.name || '<name>'} && docker compose up -d`,
            ),
            ' and invite its first owner (its README.md has the command).',
          ),
          h(
            'li',
            null,
            'Its keys and connection details (project URL, anon and service role keys, database, pooler): ',
            h('code', null, 'docker compose exec bauta node dist/keys.js'),
            ' in that folder, or Connect in its Studio.',
          ),
        ),
      );
    };
    for (const el of [name, domain, siteUrl, memory, dbMemory, dir]) el.addEventListener('input', update);
    for (const el of [pitr, unlisted]) el.addEventListener('change', update);
    update();
    const field = (/** @type {string} */ label, /** @type {HTMLElement} */ el, /** @type {string} */ hint = '') =>
      h(
        'label',
        { class: 'stack field' },
        h('span', null, label),
        el,
        hint ? h('small', { class: 'muted' }, hint) : null,
      );
    setTimeout(() => name.focus());
    return h(
      'div',
      { class: 'stack new-project' },
      field('Project name', name, 'Lowercase letters, digits and dashes.'),
      field('Domain', domain, 'The address its API and Studio answer on.'),
      h(
        'details',
        { class: 'more-options' },
        h('summary', null, 'More options'),
        h(
          'div',
          { class: 'stack' },
          field('Site URL', siteUrl, 'Where sign-in links send people back to (optional).'),
          h('div', { class: 'grid-2' }, field('App memory', memory), field('Database memory', dbMemory)),
          field('Deployment folder', dir),
          h('label', { class: 'check' }, pitr, ' Point-in-time recovery (continuous WAL archiving)'),
          h('label', { class: 'check' }, unlisted, ' Unlisted: hidden from the other projects’ Studios'),
        ),
      ),
      h(
        'p',
        { class: 'muted fine' },
        'Studio never runs Docker, so a project is created on the server: copy the command and run it there.',
      ),
      out,
      h(
        'div',
        { class: 'dialog-actions' },
        h('button', { type: 'button', class: 'secondary', onclick: () => close() }, 'Close'),
        copy,
      ),
    );
  });
}

/**
 * The project picker in the sidebar: this project's name, and the other projects to switch to.
 * Shown only when the deployment's project list has more than one project.
 * @param {HTMLElement} box the sidebar's project block
 */
export async function loadProjectSwitcher(box) {
  const list = await projectList();
  if (!list?.configured || list.projects.length < 2) return;
  const current = list.projects.find((p) => p.current);
  const select = /** @type {HTMLSelectElement} */ (
    h(
      'select',
      {
        'aria-label': 'Switch project',
        class: 'project-switch',
        onchange: () => {
          const v = select.value;
          if (v === '#/projects') location.hash = '#/projects';
          else {
            const p = list.projects.find((x) => x.name === v && !x.current);
            // Another project's Studio: you sign in there with that project's account.
            if (p) location.assign(p.studio_url);
          }
          select.value = current?.name ?? '';
        },
      },
      current ? null : h('option', { value: '' }, location.host),
      list.projects.map((p) =>
        h('option', { value: p.name, selected: p.current }, p.current ? `${p.name} (this project)` : p.name),
      ),
      h('option', { value: '#/projects' }, 'All projects…'),
    )
  );
  box.append(select);
}
