import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { PrConfig, PrTarget, WorklogConfig } from '../config/config.js';
import { WorklogError } from '../utils/errors.js';

interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/**
 * Thin git runner for one repository (the local repo or a GitHub clone).
 * Uses the git binary directly so file contents come back as exact bytes.
 */
export class Repo {
  constructor(public readonly dir: string) {}

  run(args: string[], input?: Buffer): Promise<RunResult> {
    return new Promise((resolve) => {
      const child = execFile(
        'git',
        args,
        { cwd: this.dir, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
          resolve({ code, stdout: stdout as Buffer, stderr: (stderr as Buffer).toString('utf8') });
        },
      );
      if (input) child.stdin?.end(input);
    });
  }

  /** Run git and return stdout as text; throws a WorklogError on failure. */
  async git(args: string[]): Promise<string> {
    const r = await this.run(args);
    if (r.code !== 0) {
      throw new WorklogError(`git ${args.join(' ')} failed in ${this.dir}`, r.stderr.trim().split('\n').slice(-3).join(' | '));
    }
    return r.stdout.toString('utf8');
  }

  /** Exact bytes of a path at a ref, or null when the path does not exist there. */
  async readAt(ref: string, relPath: string): Promise<Buffer | null> {
    const r = await this.run(['cat-file', 'blob', `${ref}:${relPath}`]);
    return r.code === 0 ? r.stdout : null;
  }

  /** Commits (newest first) on `ref` that touched `relPath`. */
  async commitsTouching(ref: string, relPath: string, max = 300): Promise<string[]> {
    const out = await this.git(['log', ref, `--max-count=${max}`, '--format=%H', '--', relPath]);
    return out.split('\n').filter(Boolean);
  }

  async refExists(ref: string): Promise<boolean> {
    return (await this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0;
  }

  async isAncestor(a: string, b: string): Promise<boolean> {
    return (await this.run(['merge-base', '--is-ancestor', a, b])).code === 0;
  }

  async config(key: string): Promise<string | null> {
    const r = await this.run(['config', '--get', key]);
    return r.code === 0 ? r.stdout.toString('utf8').trim() : null;
  }

  async isClean(): Promise<boolean> {
    return (await this.git(['status', '--porcelain'])).trim() === '';
  }

  async currentBranch(): Promise<string> {
    return (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  }

  async head(ref = 'HEAD'): Promise<string> {
    return (await this.git(['rev-parse', ref])).trim();
  }
}

/** A configured target, resolved against the local repository root. */
export interface ResolvedTarget extends PrTarget {
  /** Normalized prefix of local paths that belong to this target ("" = whole repo, else "dir/"). */
  prefix: string;
  cloneDir: string;
  repo: Repo;
}

export function prConfig(config: WorklogConfig): PrConfig {
  const pr = config.pr;
  if (!pr || !Array.isArray(pr.targets) || pr.targets.length === 0) {
    throw new WorklogError(
      'No "pr" settings in worklog.config.json.',
      'Add {"pr": {"targets": [{"name": "site", "localDir": "site/", "clone": "../clones/site"}]}} (see README, worklog pr).',
    );
  }
  return pr;
}

export function resolveTargets(config: WorklogConfig, root: string, only?: string): ResolvedTarget[] {
  const pr = prConfig(config);
  const targets = pr.targets.map((t) => {
    const local = t.localDir.replace(/\\/g, '/').replace(/^\.\/?$/, '').replace(/^\.\//, '');
    const prefix = local === '' ? '' : local.endsWith('/') ? local : `${local}/`;
    const cloneDir = path.resolve(root, t.clone);
    return { ...t, prefix, cloneDir, repo: new Repo(cloneDir) };
  });
  const picked = only ? targets.filter((t) => t.name === only) : targets;
  if (only && picked.length === 0) {
    throw new WorklogError(`No pr target named "${only}".`, `Known targets: ${targets.map((t) => t.name).join(', ')}`);
  }
  return picked;
}

/** The target a local path belongs to (longest matching folder wins), with the path inside the clone. */
export function targetFor(targets: ResolvedTarget[], localPath: string): { target: ResolvedTarget; repoPath: string } | null {
  const match = targets
    .filter((t) => t.prefix === '' || localPath.startsWith(t.prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return match ? { target: match, repoPath: localPath.slice(match.prefix.length) } : null;
}

/** Check that a clone exists and is safe to write into; returns its base branch. */
export async function checkClone(t: ResolvedTarget): Promise<string> {
  if (!existsSync(path.join(t.cloneDir, '.git'))) {
    throw new WorklogError(
      `Clone for "${t.name}" not found at ${t.cloneDir}.`,
      'Clone the GitHub repo there with: git clone -c core.autocrlf=false <url> <path>',
    );
  }
  const autocrlf = (await t.repo.config('core.autocrlf'))?.toLowerCase();
  if (autocrlf === 'true' || autocrlf === 'input') {
    throw new WorklogError(
      `The clone for "${t.name}" has core.autocrlf=${autocrlf}, so its files are not GitHub's exact bytes.`,
      `Run: git -C "${t.cloneDir}" config core.autocrlf false && git -C "${t.cloneDir}" checkout -f`,
    );
  }
  return baseBranch(t);
}

export async function baseBranch(t: ResolvedTarget): Promise<string> {
  if (t.baseBranch) return t.baseBranch;
  const r = await t.repo.run(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  const name = r.code === 0 ? r.stdout.toString('utf8').trim().replace(/^origin\//, '') : '';
  return name || 'main';
}

export async function fetchOrigin(t: ResolvedTarget): Promise<void> {
  await t.repo.git(['fetch', '--quiet', 'origin']);
}
