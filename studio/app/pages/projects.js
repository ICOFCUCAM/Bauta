// @ts-check
/**
 * Projects (items 488, 503, 526, 460). Several Bauta projects can run on one server, each with its
 * own Bauta, database, members and secrets. This project learns about the others only from the
 * deployment's project list (names, domains, versions), which `bauta deploy add-project` mounts
 * read-only. Switching opens the other project's Studio, where you sign in with that project's own
 * account: nothing signed in here carries over. Creating and deleting projects run Docker on the
 * server, so Studio gives the exact `bauta deploy` command; a web request never runs it.
 */
import { api } from '../api.js';
import { copyText, empty, h, icon, pageHeader, replace } from '../dom.js';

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

/** @param {ListedProject} p */
function statusBadge(p) {
  const [label, tone] = STATUS[p.status] ?? [p.status, 'warn'];
  return h('span', { class: ['badge', tone] }, label);
}

/** Open another project's Studio (a plain navigation: you sign in there). @param {ListedProject} p */
const openLink = (p, label = 'Open Studio') =>
  p.current
    ? h('span', { class: 'badge accent' }, 'This project')
    : h('a', { class: 'button secondary small', href: p.studio_url, rel: 'noopener', 'data-switch': p.name }, label);

export async function projectsPage() {
  const list = await projectList(true);
  const taken = list?.projects.map((p) => p.name) ?? [];
  return h(
    'div',
    { class: 'stack' },
    pageHeader(
      'Projects',
      null,
      'The projects on this server. Each has its own database, members and secrets; opening another one signs you in there.',
    ),
    listCard(list),
    newProjectCard(taken),
    h(
      'section',
      { class: 'card stack' },
      h('h2', null, 'Deleting a project'),
      h(
        'p',
        null,
        'A project is deleted on the server with ',
        h('code', null, 'bauta deploy remove-project'),
        ': it takes a final backup first, then removes the project’s containers, volumes, files and Caddy site. ',
        h('a', { href: '#/settings' }, 'Settings → General'),
        ' has the steps and the exact command for this project.',
      ),
    ),
  );
}

/** @param {ProjectList | null} list */
function listCard(list) {
  if (!list || !list.configured)
    return h(
      'section',
      { class: 'card stack', 'data-card': 'projects' },
      h('h2', null, 'Projects on this server'),
      list?.error
        ? h(
            'p',
            { class: 'callout warn' },
            'The deployment’s project list could not be read. Run bauta deploy projects on the server to rewrite it.',
          )
        : null,
      empty(
        'This server runs one project. Add another with bauta deploy add-project (below): this list and the project switcher then show every project on the server.',
      ),
    );
  return h(
    'section',
    { class: 'card stack', 'data-card': 'projects' },
    h('h2', null, `Projects on this server (${list.projects.length})`),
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
            ['Project', 'Domain', 'Status', 'Version', ''].map((t) => h('th', { scope: 'col' }, t)),
          ),
        ),
        h(
          'tbody',
          null,
          list.projects.map((p) =>
            h(
              'tr',
              { 'data-project': p.name },
              h('td', null, h('strong', null, p.name)),
              h('td', null, h('code', null, p.domain)),
              h('td', null, statusBadge(p)),
              h('td', null, p.version ? `v${p.version}` : p.registered_version ? `v${p.registered_version}` : '—'),
              h('td', null, openLink(p)),
            ),
          ),
        ),
      ),
    ),
    h(
      'p',
      { class: 'muted' },
      'From the deployment’s project list (names and addresses only). Projects added with --unlisted are not shown. ',
      list.updated_at ? `List updated ${new Date(list.updated_at).toLocaleString()}.` : '',
    ),
  );
}

/** The add-project command builder (item 526): fields in, the exact command out. @param {string[]} taken */
function newProjectCard(taken) {
  const input = (/** @type {string} */ label, /** @type {string} */ placeholder) =>
    /** @type {HTMLInputElement} */ (
      h('input', { type: 'text', placeholder, 'aria-label': label, autocomplete: 'off' })
    );
  const name = input('Name', 'shop');
  const domain = input('Domain', 'api.shop.example.com');
  const siteUrl = input('Site URL', 'https://shop.example.com (optional)');
  const memory = input('App memory', '1g');
  const dbMemory = input('Database memory', '1g');
  const dir = input('Deployment folder', 'deploy');
  const pitr = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
  const unlisted = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
  const out = h('div', { 'data-part': 'add-project-command' });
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
    replace(
      out,
      r.problems.length && (name.value || domain.value)
        ? h(
            'ul',
            { class: 'callout warn' },
            r.problems.map((p) => h('li', null, p)),
          )
        : null,
      commandBlock('On the server, in the folder that holds the deployment', r.command),
      h(
        'ol',
        { class: 'steps' },
        h('li', null, `Point ${r.domain || 'the domain'} at this server (DNS A/AAAA record).`),
        h('li', null, 'Run the command above, then reload Caddy as it says.'),
        h(
          'li',
          null,
          'Start the project (',
          h('code', null, `cd deploy/projects/${r.name || '<name>'} && docker compose up -d`),
          ') and invite its first owner (its README.md has the command).',
        ),
      ),
    );
  };
  for (const el of [name, domain, siteUrl, memory, dbMemory, dir]) el.addEventListener('input', update);
  for (const el of [pitr, unlisted]) el.addEventListener('change', update);
  update();
  const field = (/** @type {string} */ label, /** @type {HTMLElement} */ el) =>
    h('label', { class: 'stack' }, h('span', null, label), el);
  return h(
    'section',
    { class: 'card stack', 'data-card': 'new-project' },
    h('h2', null, 'New project'),
    h(
      'p',
      null,
      'A new project gets its own database, Bauta server, secrets and backups on this server. It is created on the server, not from Studio: fill in the fields to get the command.',
    ),
    h(
      'div',
      { class: 'grid-2' },
      field('Name', name),
      field('Domain', domain),
      field('Site URL (auth redirects)', siteUrl),
      field('Deployment folder', dir),
      field('App memory', memory),
      field('Database memory', dbMemory),
    ),
    h('label', { class: 'check' }, pitr, ' Point-in-time recovery (continuous WAL archiving)'),
    h(
      'label',
      { class: 'check' },
      unlisted,
      ' Unlisted: keep it out of this list in the other projects’ Studios (for a project with other owners)',
    ),
    out,
  );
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
