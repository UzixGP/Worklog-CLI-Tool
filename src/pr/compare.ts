import type { WorklogConfig } from '../config/config.js';
import { normHash } from './eol.js';
import { Repo, type ResolvedTarget, targetFor } from './repo.js';

export type FileStatus =
  /** GitHub's copy is an older version of yours: send it. */
  | 'local-newer'
  /** Not on GitHub yet: send it if it is your own new file. */
  | 'local-only'
  /** Your copy is an older version of GitHub's: do not send; download the newer one first. */
  | 'github-newer'
  /** Both sides changed since they last matched: do not send; merge by hand. */
  | 'both-changed'
  /** Identical apart from line endings: nothing to send. */
  | 'same'
  /** Deleted locally: never sent (worklog pr does not delete files). */
  | 'deleted-locally';

export interface FileComparison {
  localPath: string;
  repoPath: string;
  target: ResolvedTarget;
  status: FileStatus;
  /** Last development commit (not a server import) that touched the file locally. */
  lastOwnCommit: { hash: string; subject: string; date: string } | null;
  /** Uncommitted local changes exist (only the committed version is ever sent). */
  uncommitted: boolean;
}

/** Hashes (ignoring line endings) of every version of a file in a branch's history. */
async function historyHashes(repo: Repo, ref: string, relPath: string): Promise<Set<string>> {
  const hashes = new Set<string>();
  for (const commit of await repo.commitsTouching(ref, relPath)) {
    const content = await repo.readAt(commit, relPath);
    if (content) hashes.add(normHash(content));
  }
  return hashes;
}

/**
 * Decide which side is newer without a shared history: a version that appears in the
 * other side's history is the older one.
 */
export async function compareFile(
  local: Repo,
  config: WorklogConfig,
  target: ResolvedTarget,
  base: string,
  localPath: string,
  repoPath: string,
): Promise<FileComparison> {
  const ours = await local.readAt(config.workBranch, localPath);
  const theirs = await target.repo.readAt(`origin/${base}`, repoPath);
  const uncommitted = (await local.git(['status', '--porcelain', '--', localPath])).trim() !== '';
  const lastOwnCommit = await lastDevelopmentCommit(local, config, localPath);
  const result = { localPath, repoPath, target, lastOwnCommit, uncommitted };

  if (!ours) return { ...result, status: 'deleted-locally' };
  if (!theirs) return { ...result, status: 'local-only' };
  const oursHash = normHash(ours);
  const theirsHash = normHash(theirs);
  if (oursHash === theirsHash) return { ...result, status: 'same' };
  if ((await historyHashes(local, config.workBranch, localPath)).has(theirsHash)) return { ...result, status: 'local-newer' };
  if ((await historyHashes(target.repo, `origin/${base}`, repoPath)).has(oursHash)) return { ...result, status: 'github-newer' };
  return { ...result, status: 'both-changed' };
}

async function lastDevelopmentCommit(
  local: Repo,
  config: WorklogConfig,
  localPath: string,
): Promise<FileComparison['lastOwnCommit']> {
  const out = await local.git(['log', config.workBranch, '--no-merges', '--max-count=50', '--format=%h%x1f%s%x1f%as', '--', localPath]);
  for (const line of out.split('\n').filter(Boolean)) {
    const [hash = '', subject = '', date = ''] = line.split('\x1f');
    if (!subject.startsWith(config.syncCommitPrefix)) return { hash, subject, date };
  }
  return null;
}

/**
 * Files touched by your own development commits (work-only, not server imports) since `since`,
 * grouped by target. Files outside every target are returned separately.
 */
export async function recentOwnFiles(
  local: Repo,
  config: WorklogConfig,
  targets: ResolvedTarget[],
  since: string,
): Promise<{ mapped: Array<{ localPath: string; repoPath: string; target: ResolvedTarget }>; unmapped: string[] }> {
  const out = await local.git([
    'log', `${config.mainBranch}..${config.workBranch}`, '--no-merges', `--since=${since}`,
    '--format=%x1e%s', '--name-only',
  ]);
  const files = new Set<string>();
  for (const block of out.split('\x1e').filter((b) => b.trim())) {
    const [subject = '', ...names] = block.split('\n');
    if (subject.startsWith(config.syncCommitPrefix)) continue;
    for (const n of names) if (n.trim()) files.add(n.trim());
  }
  const mapped: Array<{ localPath: string; repoPath: string; target: ResolvedTarget }> = [];
  const unmapped: string[] = [];
  for (const f of [...files].sort()) {
    if (isLocalOnly(f, config.localOnly)) continue;
    const hit = targetFor(targets, f);
    if (hit) mapped.push({ localPath: f, repoPath: hit.repoPath, target: hit.target });
    else unmapped.push(f);
  }
  return { mapped, unmapped };
}

export function isLocalOnly(relPath: string, localOnly: string[]): boolean {
  return localOnly.some((entry) => (entry.endsWith('/') ? relPath.startsWith(entry) : relPath === entry || relPath.endsWith(`/${entry}`)));
}
