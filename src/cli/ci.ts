import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bold, CliError, dim, green, table, type Io } from './out.js';
import type { Project } from './project.js';
import { FRAMEWORK_STARTERS, githubWorkflow, gitlabPipeline, PROJECT_TEMPLATES } from './templates.js';

/** `stopalava templates` (design 10). */
export function templatesList(io: Io) {
  io.out(bold('Project templates') + dim('  (stopalava init --template <name>)'));
  for (const l of table(
    Object.entries(PROJECT_TEMPLATES).map(([k, t]) => [k, t.description]),
    ['Name', 'What'],
  ))
    io.out(l);
  io.out('');
  io.out(bold('Framework starters') + dim('  (stopalava init --framework <name>)'));
  for (const l of table(
    Object.entries(FRAMEWORK_STARTERS).map(([k, f]) => [k, f.description]),
    ['Name', 'What'],
  ))
    io.out(l);
}

/** `stopalava ci github|gitlab` (design 10): write the pipeline into the repository. */
export async function ciInit(
  io: Io,
  p: Project,
  kind: string | undefined,
  opts: { previewBranches?: boolean; force?: boolean },
) {
  const preview = Boolean(opts.previewBranches);
  const [file, content] =
    kind === 'github'
      ? [path.join(p.root, '.github', 'workflows', 'stopalava.yml'), githubWorkflow({ previewBranches: preview })]
      : kind === 'gitlab'
        ? [path.join(p.root, '.gitlab-ci.yml'), gitlabPipeline({ previewBranches: preview })]
        : (() => {
            throw new CliError('ci github | gitlab [--preview-branches]');
          })();
  if (existsSync(file) && !opts.force)
    throw new CliError(
      `${path.relative(p.root, file)} exists`,
      kind === 'gitlab'
        ? 'Add the jobs from `stopalava ci gitlab --force` to it by hand, or use --force.'
        : 'Use --force to replace it.',
    );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  io.out(green(`Wrote ${path.relative(p.root, file)}`));
  io.out(
    dim(
      `  Add the secrets STOPALAVA_URL and STOPALAVA_TOKEN in your ${kind === 'github' ? 'repository settings' : 'CI/CD variables'}.`,
    ),
  );
  if (preview) io.out(dim('  Each pull request gets a database branch, deleted when it closes.'));
}
