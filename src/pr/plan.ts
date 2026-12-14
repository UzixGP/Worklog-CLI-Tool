import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { WorklogError } from '../utils/errors.js';
import type { Repo } from './repo.js';

export interface PlanTarget {
  name: string;
  base: string;
  title: string;
  body: string;
  /** Commit created on the branch in the clone. */
  commit: string;
  files: Array<{ localPath: string; repoPath: string }>;
  insertions: number;
  deletions: number;
}

/** What `worklog pr prepare` built, so `push` and `status` know what to act on. */
export interface Plan {
  branch: string;
  created: string;
  pushed?: string;
  targets: PlanTarget[];
}

/** Plans live inside the local repo's .git folder: never committed, never uploaded. */
async function planDir(local: Repo): Promise<string> {
  const gitDir = (await local.git(['rev-parse', '--absolute-git-dir'])).trim();
  return path.join(gitDir, 'worklog', 'pr');
}

const fileName = (branch: string) => `${branch.replace(/[^\w.-]+/g, '_')}.json`;

export async function savePlan(local: Repo, plan: Plan): Promise<string> {
  const dir = await planDir(local);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, fileName(plan.branch));
  await writeFile(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

/** The plan for `branch`, or the most recently written one. */
export async function loadPlan(local: Repo, branch?: string): Promise<Plan> {
  const dir = await planDir(local);
  let file: string | undefined;
  if (branch) file = path.join(dir, fileName(branch));
  else {
    let names: string[] = [];
    try { names = (await readdir(dir)).filter((n) => n.endsWith('.json')); } catch { /* none yet */ }
    const dated = await Promise.all(names.map(async (n) => ({ n, t: (await stat(path.join(dir, n))).mtimeMs })));
    const latest = dated.sort((a, b) => b.t - a.t)[0];
    if (latest) file = path.join(dir, latest.n);
  }
  if (!file) throw new WorklogError('No pull request plan yet.', 'Run "worklog pr prepare <files...>" first.');
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Plan;
  } catch {
    throw new WorklogError(`No plan for branch "${branch}".`, 'Check the name with "worklog pr status", or run "worklog pr prepare".');
  }
}
