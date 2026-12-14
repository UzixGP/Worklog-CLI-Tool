import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import chalk from 'chalk';
import type { Command } from 'commander';
import { loadConfig, type WorklogConfig } from '../config/config.js';
import { GitService } from '../git/repo.js';
import { checkBranch, DEFAULT_NEVER_UPLOAD, type CheckResult } from '../pr/checks.js';
import { compareFile, recentOwnFiles, type FileComparison, type FileStatus } from '../pr/compare.js';
import { applyEol, detectEol } from '../pr/eol.js';
import { prefilledPrUrl, webUrl } from '../pr/links.js';
import { loadPlan, savePlan, type Plan, type PlanTarget } from '../pr/plan.js';
import { checkClone, fetchOrigin, prConfig, Repo, resolveTargets, targetFor, type ResolvedTarget } from '../pr/repo.js';
import { todayISO } from '../utils/dates.js';
import { WorklogError } from '../utils/errors.js';
import { log, runAction } from '../utils/logger.js';
import { toRepoRelative } from '../utils/paths.js';

const DEFAULT_SINCE = '14 days ago';

const STATUS_STYLE: Record<FileStatus, { order: number; paint: (s: string) => string; hint: string }> = {
  'local-newer': { order: 0, paint: chalk.green, hint: 'send' },
  'local-only': { order: 1, paint: chalk.cyan, hint: 'new file; send if it is yours' },
  'both-changed': { order: 2, paint: chalk.red, hint: 'both sides changed; merge by hand' },
  'github-newer': { order: 3, paint: chalk.yellow, hint: 'GitHub is newer; download it first' },
  'deleted-locally': { order: 4, paint: chalk.dim, hint: 'deleted here; never sent' },
  same: { order: 5, paint: chalk.dim, hint: 'already identical' },
};

export function registerPrCommand(program: Command): void {
  const pr = program
    .command('pr')
    .description('Turn committed work into pull requests: one branch and one pull request per GitHub repository (see "pr" in worklog.config.json)');

  pr.command('compare')
    .description('Compare your committed files with each GitHub clone (line endings ignored): which side is newer')
    .argument('[files...]', 'files to compare (default: files from your own commits since --since)')
    .option('--since <when>', `how far back to look for your commits (default "${DEFAULT_SINCE}")`)
    .option('-t, --target <name>', 'only this target')
    .option('--all', 'also list files that are already identical')
    .option('--json', 'machine-readable output')
    .action(runAction(compareAction));

  pr.command('prepare')
    .description('Create the pull request branch in each clone from your committed files, commit it and run the checks (nothing is pushed)')
    .argument('[files...]', 'files to send (local paths)')
    .option('--newer', 'send every file that compare marks local-newer, plus new files from your own commits')
    .option('--since <when>', `with --newer: how far back to look (default "${DEFAULT_SINCE}")`)
    .option('-t, --target <name>', 'only this target')
    .option('--title <title>', 'pull request title (default: "<titlePrefix>changes <date> (N files)")')
    .option('-m, --body <text>', 'pull request description, placed above the generated file list')
    .option('--body-file <path>', 'read the description from a file')
    .option('-b, --branch <name>', 'branch name (default: "<branchPrefix><date>")')
    .option('--replace', 'recreate the branch if it exists locally and was never pushed')
    .option('--force', 'also send files that compare marks github-newer or both-changed')
    .action(runAction(prepareAction));

  pr.command('push')
    .description('Re-run the checks, push the prepared branch (never the base branch) and print prefilled pull request links')
    .option('-b, --branch <name>', 'plan to push (default: the latest one)')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(runAction(pushAction));

  pr.command('status')
    .description('Show whether a prepared branch is pushed, open or merged (including squash merges)')
    .option('-b, --branch <name>', 'plan to check (default: the latest one)')
    .action(runAction(statusAction));
}

async function setup(targetName?: string): Promise<{ root: string; config: WorklogConfig; local: Repo; targets: ResolvedTarget[] }> {
  const root = await new GitService().ensureRepo();
  const config = await loadConfig(root);
  return { root, config, local: new Repo(root), targets: resolveTargets(config, root, targetName) };
}

/** Fetch each target once and return its base branch. */
async function readyTargets(targets: ResolvedTarget[]): Promise<Map<ResolvedTarget, string>> {
  const bases = new Map<ResolvedTarget, string>();
  for (const t of targets) {
    const base = await checkClone(t);
    await fetchOrigin(t);
    if (!(await t.repo.refExists(`origin/${base}`))) {
      throw new WorklogError(`origin/${base} not found in the clone for "${t.name}".`, 'Set "baseBranch" for this target in worklog.config.json.');
    }
    bases.set(t, base);
  }
  return bases;
}

async function compareMany(
  local: Repo,
  config: WorklogConfig,
  root: string,
  targets: ResolvedTarget[],
  files: string[],
  since: string,
): Promise<{ results: FileComparison[]; unmapped: string[]; bases: Map<ResolvedTarget, string> }> {
  let mapped: Array<{ localPath: string; repoPath: string; target: ResolvedTarget }>;
  let unmapped: string[];
  if (files.length > 0) {
    mapped = [];
    unmapped = [];
    for (const f of [...new Set(files.map((x) => toRepoRelative(x, root)))]) {
      const hit = targetFor(targets, f);
      if (hit) mapped.push({ localPath: f, repoPath: hit.repoPath, target: hit.target });
      else unmapped.push(f);
    }
  } else {
    ({ mapped, unmapped } = await recentOwnFiles(local, config, targets, since));
  }
  const bases = await readyTargets([...new Set(mapped.map((m) => m.target))]);
  const results: FileComparison[] = [];
  for (const m of mapped) {
    results.push(await compareFile(local, config, m.target, bases.get(m.target) as string, m.localPath, m.repoPath));
  }
  return { results, unmapped, bases };
}

async function compareAction(files: string[], opts: { since?: string; target?: string; all?: boolean; json?: boolean }): Promise<void> {
  const { root, config, local, targets } = await setup(opts.target);
  const since = opts.since ?? DEFAULT_SINCE;
  const { results, unmapped } = await compareMany(local, config, root, targets, files, since);

  if (opts.json) {
    log.plain(JSON.stringify(results.map((r) => ({
      target: r.target.name, localPath: r.localPath, repoPath: r.repoPath, status: r.status,
      lastOwnCommit: r.lastOwnCommit, uncommitted: r.uncommitted,
    })), null, 2));
    return;
  }
  const shown = results.filter((r) => opts.all || r.status !== 'same');
  log.heading(`Compare with GitHub${files.length ? '' : ` — your commits since ${since}`}`);
  if (shown.length === 0) log.info(results.length ? 'Everything is already identical on GitHub.' : 'No committed files to compare.');
  for (const t of targets) {
    const rows = shown.filter((r) => r.target === t).sort((a, b) => STATUS_STYLE[a.status].order - STATUS_STYLE[b.status].order);
    if (rows.length === 0) continue;
    log.plain();
    log.plain(chalk.bold(`${t.name}  (${t.prefix || './'} → ${t.cloneDir})`));
    for (const r of rows) {
      const st = STATUS_STYLE[r.status];
      const own = r.lastOwnCommit ? chalk.dim(`  ${r.lastOwnCommit.date} ${r.lastOwnCommit.hash} ${r.lastOwnCommit.subject}`) : chalk.dim('  (no commit of yours)');
      const dirty = r.uncommitted ? chalk.yellow('  [uncommitted changes: only the committed version is sent]') : '';
      log.plain(`  ${st.paint(r.status.padEnd(15))} ${r.repoPath}${own}${dirty}`);
    }
  }
  if (unmapped.length) {
    log.plain();
    log.dim(`Not under any target (never sent): ${unmapped.join(', ')}`);
  }
  const ready = results.filter((r) => r.status === 'local-newer' || (r.status === 'local-only' && r.lastOwnCommit));
  log.plain();
  if (ready.length) log.info(`${ready.length} file(s) ready to send. Next: worklog pr prepare <files...>  (or --newer for all of them)`);
}

async function prepareAction(
  files: string[],
  opts: { newer?: boolean; since?: string; target?: string; title?: string; body?: string; bodyFile?: string; branch?: string; replace?: boolean; force?: boolean },
): Promise<void> {
  const { root, config, local, targets } = await setup(opts.target);
  const pr = prConfig(config);
  if (!opts.newer && files.length === 0) {
    throw new WorklogError('Name the files to send, or use --newer.', 'See which files are ready with: worklog pr compare');
  }
  const { results, unmapped, bases } = await compareMany(local, config, root, targets, opts.newer ? [] : files, opts.since ?? DEFAULT_SINCE);
  if (!opts.newer && unmapped.length) {
    throw new WorklogError(`Not under any pr target: ${unmapped.join(', ')}`, 'Check "localDir" of the targets in worklog.config.json.');
  }

  let picked = results;
  if (opts.newer) picked = results.filter((r) => r.status === 'local-newer' || (r.status === 'local-only' && r.lastOwnCommit));
  const blocked = picked.filter((r) => r.status === 'deleted-locally' || (!opts.force && (r.status === 'github-newer' || r.status === 'both-changed')));
  if (blocked.length) {
    throw new WorklogError(
      `Not sent: ${blocked.map((r) => `${r.localPath} (${r.status})`).join(', ')}`,
      'Download the newer copy first (worklog sync), or pass --force if you are sure your version should win.',
    );
  }
  for (const r of picked.filter((x) => x.uncommitted)) log.warn(`${r.localPath} has uncommitted changes; the committed version is sent.`);
  const sending = picked.filter((r) => r.status !== 'same');
  for (const r of picked.filter((x) => x.status === 'same')) log.dim(`${r.localPath}: already identical on GitHub, skipped`);
  if (sending.length === 0) {
    log.info('Nothing to send.');
    return;
  }

  const date = todayISO();
  const branch = opts.branch ?? `${pr.branchPrefix ?? ''}${date}`;
  const userBody = opts.bodyFile ? (await readFile(opts.bodyFile, 'utf8')).trim() : (opts.body ?? '').trim();
  const maxFiles = pr.maxFiles ?? 20;
  const neverUpload = [...DEFAULT_NEVER_UPLOAD, ...(pr.neverUpload ?? [])];
  const plan: Plan = { branch, created: new Date().toISOString(), targets: [] };

  for (const t of targets) {
    const mine = sending.filter((r) => r.target === t);
    if (mine.length === 0) continue;
    const base = bases.get(t) as string;
    if (mine.length > maxFiles) {
      throw new WorklogError(`${t.name}: ${mine.length} files; the limit is ${maxFiles} per pull request.`, 'Split them into two runs with different --branch names.');
    }
    await createBranch(t, base, branch, Boolean(opts.replace));

    for (const r of mine) {
      const ours = await local.readAt(config.workBranch, r.localPath);
      if (!ours) throw new WorklogError(`${r.localPath} is not committed on ${config.workBranch}.`, 'Commit it first (worklog commit); only committed work is sent.');
      const theirs = await t.repo.readAt(`origin/${base}`, r.repoPath);
      const style = (theirs && detectEol(theirs)) || pr.newFileEol || 'lf';
      const dest = path.join(t.cloneDir, r.repoPath);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, applyEol(ours, style));
      await t.repo.git(['add', '--', r.repoPath]);
    }

    const title = opts.title ?? `${pr.titlePrefix ?? ''}changes ${date} (${mine.length} file${mine.length === 1 ? '' : 's'})`;
    const body = [userBody, generatedBody(mine)].filter(Boolean).join('\n\n');
    const identity = pr.author ? ['-c', `user.name=${pr.author.name}`, '-c', `user.email=${pr.author.email}`] : [];
    await t.repo.git([...identity, 'commit', '-q', '-m', title]);
    const commit = await t.repo.head();
    const check = await checkBranch(t, base, branch, mine.map((r) => r.repoPath), { maxFiles, neverUpload });
    plan.targets.push({ name: t.name, base, title, body, commit, files: mine.map((r) => ({ localPath: r.localPath, repoPath: r.repoPath })), insertions: check.insertions, deletions: check.deletions });
    printTarget(t, base, branch, plan.targets.at(-1) as PlanTarget, check);
    if (check.errors.length) process.exitCode = 1;
  }

  await savePlan(local, plan);
  log.plain();
  log.info('Nothing has been pushed. Review the branches, then: worklog pr push' + (opts.branch ? ` --branch ${branch}` : ''));
}

/** Branch from the base in a clean clone; refuses to touch a branch that was already pushed. */
async function createBranch(t: ResolvedTarget, base: string, branch: string, replace: boolean): Promise<void> {
  if (!(await t.repo.isClean())) {
    throw new WorklogError(`The clone for "${t.name}" has uncommitted changes.`, `Look at them with: git -C "${t.cloneDir}" status`);
  }
  const remote = (await t.repo.git(['ls-remote', '--heads', 'origin', branch])).trim();
  if (remote) throw new WorklogError(`Branch ${branch} is already on GitHub for "${t.name}".`, 'Pick another name with --branch (e.g. add -b).');
  if (await t.repo.refExists(`refs/heads/${branch}`)) {
    if (!replace) throw new WorklogError(`Branch ${branch} already exists in the clone for "${t.name}".`, 'It was never pushed: re-run with --replace to rebuild it.');
    if ((await t.repo.currentBranch()) === branch) await t.repo.git(['switch', '-q', '--detach', `origin/${base}`]);
    await t.repo.git(['branch', '-D', branch]);
  }
  await t.repo.git(['switch', '-q', '--no-track', '-c', branch, `origin/${base}`]);
}

/** One "## <commit subject>" section per fix, listing its files. */
function generatedBody(files: FileComparison[]): string {
  const groups = new Map<string, string[]>();
  for (const f of files) {
    const key = f.lastOwnCommit?.subject ?? 'Other changes';
    groups.set(key, [...(groups.get(key) ?? []), f.repoPath]);
  }
  return [...groups].map(([subject, paths]) => `## ${subject}\n${paths.map((p) => `- ${p}`).join('\n')}`).join('\n\n');
}

function printTarget(t: ResolvedTarget, base: string, branch: string, p: PlanTarget, check: CheckResult): void {
  log.heading(`${t.name}: ${base} ← ${branch}  (${p.commit.slice(0, 7)})`);
  log.plain(`  ${chalk.bold(p.title)}`);
  log.plain(`  ${p.files.length} file(s), ${chalk.green(`+${p.insertions}`)} ${chalk.red(`-${p.deletions}`)}`);
  for (const f of p.files) log.item(f.repoPath);
  for (const n of check.notes) log.warn(n);
  if (check.errors.length) for (const e of check.errors) log.error(e);
  else log.success('checks passed');
}

async function pushAction(opts: { branch?: string; yes?: boolean }): Promise<void> {
  const { config, local, targets: all } = await setup();
  const pr = prConfig(config);
  const plan = await loadPlan(local, opts.branch);
  const neverUpload = [...DEFAULT_NEVER_UPLOAD, ...(pr.neverUpload ?? [])];
  const pairs: Array<{ t: ResolvedTarget; p: PlanTarget }> = [];

  for (const p of plan.targets) {
    const t = all.find((x) => x.name === p.name);
    if (!t) throw new WorklogError(`Target "${p.name}" from the plan is no longer in worklog.config.json.`);
    await checkClone(t);
    await fetchOrigin(t);
    const head = (await t.repo.run(['rev-parse', `refs/heads/${plan.branch}`])).stdout.toString().trim();
    if (head !== p.commit) {
      throw new WorklogError(`${t.name}: branch ${plan.branch} changed since prepare.`, 'Re-run: worklog pr prepare ... --replace');
    }
    const check = await checkBranch(t, p.base, plan.branch, p.files.map((f) => f.repoPath), { maxFiles: pr.maxFiles ?? 20, neverUpload });
    if (check.errors.length) {
      throw new WorklogError(`${t.name}: checks failed, nothing was pushed.`, check.errors.join(' | '));
    }
    pairs.push({ t, p });
  }

  log.heading(`Push ${plan.branch}`);
  for (const { t, p } of pairs) log.item(`${t.name}: ${p.files.length} file(s) → ${p.base}  "${p.title}"`);
  if (!opts.yes) {
    if (!process.stdin.isTTY) throw new WorklogError('Confirmation needed.', 'Run it in a terminal, or pass --yes.');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question('Push these branches to GitHub? [y/N] ')).trim().toLowerCase();
    rl.close();
    if (answer !== 'y' && answer !== 'yes') {
      log.info('Nothing pushed.');
      return;
    }
  }

  for (const { t, p } of pairs) {
    await t.repo.git(['push', '--quiet', '-u', 'origin', `refs/heads/${plan.branch}:refs/heads/${plan.branch}`]);
    log.success(`${t.name}: pushed ${plan.branch}`);
    const web = await webUrl(t.repo);
    const added = (await t.repo.git(['diff', '--name-status', '--no-renames', `origin/${p.base}`, plan.branch])).split('\n').filter((l) => l.startsWith('A')).length;
    const footer = `${p.files.length} file${p.files.length === 1 ? '' : 's'}: ${added} added, ${p.files.length - added} modified, no deletes.`;
    if (web) log.plain(`  Open the pull request: ${prefilledPrUrl(web, p.base, plan.branch, p.title, `${p.body}\n\n${footer}`)}`);
    else log.dim('  (could not work out the web address of origin; open the pull request on the site)');
  }
  plan.pushed = new Date().toISOString();
  await savePlan(local, plan);
}

async function statusAction(opts: { branch?: string }): Promise<void> {
  const { local, targets: all } = await setup();
  const plan = await loadPlan(local, opts.branch);
  log.heading(`${plan.branch}  (prepared ${plan.created.slice(0, 10)}${plan.pushed ? `, pushed ${plan.pushed.slice(0, 10)}` : ''})`);
  for (const p of plan.targets) {
    const t = all.find((x) => x.name === p.name);
    if (!t) {
      log.warn(`${p.name}: no longer in worklog.config.json`);
      continue;
    }
    await fetchOrigin(t);
    const onRemote = (await t.repo.git(['ls-remote', '--heads', 'origin', plan.branch])).trim() !== '';
    let state: string;
    if (await t.repo.isAncestor(p.commit, `origin/${p.base}`)) state = chalk.green('MERGED');
    else if (await allFilesOnBase(t, p)) state = chalk.green('MERGED (squash/rebase)');
    else if (onRemote) state = chalk.cyan('PUSHED, not merged yet');
    else state = chalk.yellow('NOT PUSHED');
    log.plain(`  ${p.name.padEnd(20)} ${state}  ${p.files.length} file(s) → ${p.base}`);
  }
}

/** Squash or rebase merges leave a different commit; the files themselves tell. */
async function allFilesOnBase(t: ResolvedTarget, p: PlanTarget): Promise<boolean> {
  for (const f of p.files) {
    const ours = await t.repo.readAt(p.commit, f.repoPath);
    const onBase = await t.repo.readAt(`origin/${p.base}`, f.repoPath);
    if (!ours || !onBase || !ours.equals(onBase)) return false;
  }
  return true;
}
