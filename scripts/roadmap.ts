/**
 * The roadmap register: docs/roadmap/register.json is the single source of
 * truth for every planned feature and its status. This script validates it and
 * renders docs/roadmap/REGISTER.md (everything) and docs/roadmap/QUEUE.md (what is left, in build order).
 *
 *   npm run roadmap          regenerate REGISTER.md and QUEUE.md
 *   npm run roadmap:check    fail if the register is invalid or either page is stale (runs in CI)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jsonPath = path.join(root, 'docs/roadmap/register.json');
const mdPath = path.join(root, 'docs/roadmap/REGISTER.md');
const queuePath = path.join(root, 'docs/roadmap/QUEUE.md');

type Status = 'open' | 'in_progress' | 'partial' | 'done' | 'wont_do';
interface Item {
  id: string;
  area: string;
  name: string;
  what: string;
  importance: string;
  effort: string;
  phase: number;
  rank: number | null;
  status: Status;
  verified: string;
  done_in: string[];
  source: string;
  action?: string;
}
interface Register {
  updated: string;
  baseline_version: string;
  statuses: Record<Status, string>;
  items: Item[];
}

const PHASES: Record<number, string> = {
  1: 'Trust & safety',
  2: 'Developer experience',
  3: 'Platform & Studio parity',
  4: 'AI-native backend',
  5: 'Scale & enterprise',
  6: 'Ecosystem & commercialization',
};
const BUILD_ORDER: Record<number, string> = {
  1: 'Backup, restore and PITR',
  2: 'Scoped admin identities and RBAC',
  3: 'Distributed security/rate-limit coordination',
  4: 'CLI + local development environment',
  5: 'Publish JavaScript SDK to npm',
  6: 'Production deployment and upgrade manager',
  7: 'S3-compatible storage + object backend abstraction',
  8: 'Unified logs explorer and metrics dashboards',
  9: 'Database schema visualizer and full object explorer',
  10: 'Migration preview, diff, validation and rollback workflow',
  11: 'Advanced database advisor',
  12: 'Connect wizard and framework integration center',
  13: 'AI database/security assistant with permissioned actions',
  14: 'GraphQL API and broader API compatibility',
  15: 'Database branching and isolated preview environments',
};
const ICON: Record<Status, string> = { open: '⬜', in_progress: '🔨', partial: '🟨', done: '✅', wont_do: '⛔' };

export function validate(reg: Register): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const i of reg.items) {
    if (!/^[A-Z]+(-[A-Z]+)?-\d{2}$/.test(i.id)) problems.push(`${i.id}: malformed id`);
    if (ids.has(i.id)) problems.push(`${i.id}: duplicate id`);
    ids.add(i.id);
    if (!(i.status in reg.statuses)) problems.push(`${i.id}: unknown status "${i.status}"`);
    if (!PHASES[i.phase]) problems.push(`${i.id}: unknown phase ${i.phase}`);
    if (i.rank !== null && !BUILD_ORDER[i.rank]) problems.push(`${i.id}: unknown rank ${i.rank}`);
    if (!i.name || !i.what) problems.push(`${i.id}: name and description are required`);
    if (i.status === 'done' && !i.verified && i.done_in.length === 0) {
      problems.push(`${i.id}: done items need evidence (done_in commits/tests, or a verified note)`);
    }
    if ((i.status === 'partial' || i.status === 'wont_do') && !i.verified) {
      problems.push(`${i.id}: ${i.status} items need a note explaining what exists or why`);
    }
  }
  return problems;
}

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function render(reg: Register): string {
  const items = reg.items;
  const count = (f: (i: Item) => boolean) => items.filter(f).length;
  const out: string[] = [];
  out.push('# Stopalava roadmap register');
  out.push('');
  out.push(
    '<!-- Generated from register.json by `npm run roadmap`. Edit register.json, not this file. -->',
    '',
    `Every feature, gap and risk from the [external review](chatgpt-review.md), each checked against the code. This register is the single queue that work is taken from. Baseline: Stopalava ${reg.baseline_version}. Last updated: ${reg.updated}.`,
    '',
    '## How the register works',
    '',
    '1. **One source of truth.** Items live in `register.json`; this page is generated from it. CI fails if the two drift apart or an entry is invalid.',
    '2. **Verified, not assumed.** Every status was checked in the code. Where the review was wrong or out of date, the **Note** column says what really exists.',
    '3. **Order of work.** Items are built by build-order rank first (the review’s top 15), then by phase, then by importance. Large items get a short design note in `docs/roadmap/designs/` before code.',
    '4. **Definition of done.** Code, automated tests, documentation and a changelog entry, all passing CI. Only then does an item move to ✅, with the commit and test files recorded in `done_in`.',
    '5. **Honest statuses.** 🟨 means part of it exists (the note says which part). ⛔ means a deliberate decision not to build it, with the reason.',
    '',
    `Statuses: ${(Object.keys(reg.statuses) as Status[]).map((s) => `${ICON[s]} ${reg.statuses[s]}`).join(' · ')}`,
    '',
    '## Progress',
    '',
    '| Phase | Items | ✅ Done | 🟨 Partial | 🔨 In progress | ⬜ Open |',
    '| --- | --- | --- | --- | --- | --- |',
  );
  for (const [p, name] of Object.entries(PHASES)) {
    const inP = (i: Item) => i.phase === Number(p);
    out.push(
      `| ${p}. ${name} | ${count(inP)} | ${count((i) => inP(i) && i.status === 'done')} | ${count((i) => inP(i) && i.status === 'partial')} | ${count((i) => inP(i) && i.status === 'in_progress')} | ${count((i) => inP(i) && i.status === 'open')} |`,
    );
  }
  out.push(
    `| **Total** | **${items.length}** | **${count((i) => i.status === 'done')}** | **${count((i) => i.status === 'partial')}** | **${count((i) => i.status === 'in_progress')}** | **${count((i) => i.status === 'open')}** |`,
    '',
    '## Build order',
    '',
    'The review’s top 15, in order, with the register items each one covers.',
    '',
    '| # | Work package | Items | Status |',
    '| --- | --- | --- | --- |',
  );
  for (const [r, name] of Object.entries(BUILD_ORDER)) {
    const its = items.filter((i) => i.rank === Number(r));
    const done = its.filter((i) => i.status === 'done').length;
    const state = its.some((i) => i.status === 'in_progress')
      ? '🔨 in progress'
      : done === its.length
        ? '✅ done'
        : `${done}/${its.length} done`;
    out.push(`| ${r} | ${name} | ${its.map((i) => i.id).join(', ')} | ${state} |`);
  }
  out.push('');
  const areas = [...new Set(items.map((i) => i.area))];
  out.push(
    '## All items',
    '',
    areas
      .map(
        (a) =>
          `[${a}](#${a
            .toLowerCase()
            .replace(/[^a-z0-9 -]/g, '')
            .replace(/ /g, '-')})`,
      )
      .join(' · '),
    '',
  );
  for (const a of areas) {
    out.push(
      `### ${a}`,
      '',
      '| ID | Status | Item | What it does | Importance | Effort | Phase | Note |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const i of items.filter((x) => x.area === a)) {
      const note = [
        i.verified,
        i.action ? `Recommended: ${i.action}` : '',
        i.done_in.length ? `Done in: ${i.done_in.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      out.push(
        `| ${i.id} | ${ICON[i.status]} | ${esc(i.name)}${i.rank ? ` (#${i.rank})` : ''} | ${esc(i.what)} | ${esc(i.importance)} | ${esc(i.effort)} | ${i.phase} | ${esc(note)} |`,
      );
    }
    out.push('');
  }
  return out.join('\n');
}

const IMPORTANCE_ORDER = (s: string) => (/must/i.test(s) ? 0 : /should|high/i.test(s) ? 1 : /nice/i.test(s) ? 3 : 2);

/** What is left, in the order it gets built: build-order rank, then phase, then importance, then area. */
export function queue(reg: Register): Item[] {
  const areas = [...new Set(reg.items.map((i) => i.area))];
  return reg.items
    .filter((i) => i.status === 'open' || i.status === 'partial' || i.status === 'in_progress')
    .sort(
      (a, b) =>
        (a.status === 'in_progress' ? 0 : 1) - (b.status === 'in_progress' ? 0 : 1) ||
        (a.rank ?? 99) - (b.rank ?? 99) ||
        a.phase - b.phase ||
        IMPORTANCE_ORDER(a.importance) - IMPORTANCE_ORDER(b.importance) ||
        areas.indexOf(a.area) - areas.indexOf(b.area) ||
        a.id.localeCompare(b.id),
    );
}

export function renderQueue(reg: Register): string {
  const q = queue(reg);
  const done = reg.items.filter((i) => i.status === 'done').length;
  const out = [
    '# Work queue',
    '',
    '<!-- Generated from register.json by `npm run roadmap`. Edit register.json, not this file. -->',
    '',
    `Everything still to build, in the order it gets built: build-order rank (the review’s top 15) first, then phase, then importance. Work is taken from the top. **${q.length} items left** (${q.filter((i) => i.status === 'partial').length} partly built, ${q.filter((i) => i.status === 'open').length} not started); ${done} of ${reg.items.length} done. The full register with notes is [REGISTER.md](REGISTER.md).`,
    '',
    '| # | ID | Status | Item | Area | Phase | Build order | Importance | Note |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  q.forEach((i, n) =>
    out.push(
      `| ${n + 1} | ${i.id} | ${ICON[i.status]} | ${esc(i.name)} | ${esc(i.area)} | ${i.phase}. ${PHASES[i.phase]} | ${i.rank ? `#${i.rank}` : ''} | ${esc(i.importance)} | ${esc(i.status === 'partial' ? i.verified : '')} |`,
    ),
  );
  return out.join('\n') + '\n';
}

const reg = JSON.parse(readFileSync(jsonPath, 'utf8')) as Register;
const problems = validate(reg);
if (problems.length) {
  console.error(`register.json is invalid:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
const { format, resolveConfig } = await import('prettier');
const md = await format(render(reg), { ...(await resolveConfig(mdPath)), filepath: mdPath });
const qmd = await format(renderQueue(reg), { ...(await resolveConfig(queuePath)), filepath: queuePath });
if (process.argv.includes('--check')) {
  for (const [file, text] of [
    [mdPath, md],
    [queuePath, qmd],
  ] as const) {
    if (readFileSync(file, 'utf8') !== text) {
      console.error(`${path.relative(root, file)} is out of date: run \`npm run roadmap\`.`);
      process.exit(1);
    }
  }
  console.log(`Roadmap register OK: ${reg.items.length} items, ${queue(reg).length} left.`);
} else {
  writeFileSync(mdPath, md);
  writeFileSync(queuePath, qmd);
  console.log(
    `Wrote ${path.relative(root, mdPath)} (${reg.items.length} items) and QUEUE.md (${queue(reg).length} left).`,
  );
}
