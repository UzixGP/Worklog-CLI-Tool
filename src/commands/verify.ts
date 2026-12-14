import path from 'node:path';
import chalk from 'chalk';
import type { Command } from 'commander';
import { loadConfig, resolveServer, type WorklogConfig } from '../config/config.js';
import { GitService } from '../git/repo.js';
import { buildReport } from '../report/generator.js';
import { RemoteMirror, promptPassword } from '../sftp/server.js';
import { isoDate, todayISO, validateDate } from '../utils/dates.js';
import { log, runAction } from '../utils/logger.js';
import { toRepoRelative } from '../utils/paths.js';

interface VerifyOptions {
  date?: string;
  server?: string;
}

type UploadStatus =
  /** Server matches the latest commit on the work branch. */
  | 'live'
  /** Server still matches the last SFTP snapshot, so the upload never happened. */
  | 'notUploaded'
  /** File is committed on work but absent from the server. */
  | 'missing'
  /** Server matches neither the snapshot nor work: someone else changed it, or a wrong file landed. */
  | 'different'
  /** Deleted on work but still present on the server. */
  | 'stillOnServer'
  /** Not in the work branch at all (explicit file that was never committed). */
  | 'notCommitted';

interface FileResult {
  path: string;
  status: UploadStatus;
  remoteTime?: number;
}

/** A server file changed that day in one of the same folders, but not part of the checked set. */
interface StrayUpload {
  path: string;
  remoteTime: number;
  /** null when there is no committed local copy to compare against. */
  sameAsLocal: boolean | null;
}

export function registerVerifyCommand(program: Command): void {
  program
    .command('verify')
    .description(
      "Check over SFTP that the day's committed files are live on the server (read-only)",
    )
    .argument('[files...]', "specific files to check instead of the day's development commits")
    .option('-d, --date <date>', 'day whose commits to check, as YYYY-MM-DD (defaults to today)')
    .option('-s, --server <name>', 'server from worklog.config.json "servers" to check (defaults to "defaultServer")')
    .action(runAction(verifyAction));
}

async function verifyAction(files: string[], options: VerifyOptions): Promise<void> {
  const git = new GitService();
  const root = await git.ensureRepo();
  const config = await loadConfig(root);
  const { name: serverName, sftp } = resolveServer(config, options.server);

  const date = options.date ? validateDate(options.date) : todayISO();
  // Local-only files (config "localOnly") are skipped for the day's commits; files named on the command line are always checked.
  const committed =
    files.length > 0 ? [] : (await buildReport(git, config, date)).filesModified.map((f) => f.path);
  const skipped = committed.filter((p) => isLocalOnly(p, config.localOnly));
  const relPaths =
    files.length > 0
      ? [...new Set(files.map((f) => toRepoRelative(f, root)))].sort()
      : committed.filter((p) => !isLocalOnly(p, config.localOnly));

  if (relPaths.length === 0) {
    log.info(
      skipped.length > 0
        ? `Only local-only files committed on ${date} (${skipped.join(', ')}), nothing to verify.`
        : `No development commits on ${date}, nothing to verify.`,
    );
    return;
  }

  const status = await git.status();
  const uncommitted = status.files
    .filter((f) => f.index !== '?' && f.working_dir !== '?')
    .map((f) => f.path)
    .sort();

  const password = await promptPassword(`SFTP password for ${sftp.username}@${sftp.host} (${serverName}): `);
  const mirror = new RemoteMirror(sftp);
  await mirror.connect(password);

  const results: FileResult[] = [];
  const strays: StrayUpload[] = [];
  try {
    for (const relPath of relPaths) {
      results.push(await checkFile(git, config, mirror, relPath));
    }

    const checked = new Set(relPaths);
    const dirs = [...new Set(relPaths.map((p) => path.posix.dirname(p)))];
    for (const dir of dirs) {
      for (const entry of await mirror.listFiles(dir)) {
        const relPath = dir === '.' ? entry.name : `${dir}/${entry.name}`;
        if (checked.has(relPath) || isoDate(new Date(entry.modifyTime)) !== date) continue;
        const remote = await mirror.read(relPath);
        const local = await git.readFileAt(config.workBranch, relPath);
        strays.push({
          path: relPath,
          remoteTime: entry.modifyTime,
          sameAsLocal: local && remote ? sameContent(local, remote.content) : null,
        });
      }
    }
  } finally {
    await mirror.end();
  }

  log.plain(render(date, `${serverName} (${sftp.username}@${sftp.host})`, results, strays, uncommitted, skipped));

  if (results.some((r) => r.status !== 'live') || strays.length > 0) {
    process.exitCode = 1;
  }
}

async function checkFile(
  git: GitService,
  config: WorklogConfig,
  mirror: RemoteMirror,
  relPath: string,
): Promise<FileResult> {
  const expected = await git.readFileAt(config.workBranch, relPath);
  const baseline = await git.readFileAt(config.mainBranch, relPath);
  const remote = await mirror.read(relPath);
  const remoteTime = remote?.modifyTime;

  if (!expected) {
    if (!baseline) return { path: relPath, status: 'notCommitted', remoteTime };
    return { path: relPath, status: remote ? 'stillOnServer' : 'live', remoteTime };
  }
  if (!remote) return { path: relPath, status: 'missing' };
  if (sameContent(remote.content, expected)) return { path: relPath, status: 'live', remoteTime };
  if (baseline && sameContent(remote.content, baseline)) {
    return { path: relPath, status: 'notUploaded', remoteTime };
  }
  return { path: relPath, status: 'different', remoteTime };
}

/** Compare ignoring CR, since local copies are CRLF and FileZilla uploads text as LF. */
function sameContent(a: Buffer, b: Buffer): boolean {
  return stripCR(a).equals(stripCR(b));
}

/** True for files that are never uploaded (config "localOnly"); an entry ending in "/" covers a whole folder. */
function isLocalOnly(relPath: string, localOnly: string[]): boolean {
  return localOnly.some((entry) => (entry.endsWith('/') ? relPath.startsWith(entry) : relPath === entry));
}

function stripCR(buf: Buffer): Buffer {
  return Buffer.from(buf.filter((byte) => byte !== 0x0d));
}

function when(ms: number | undefined): string {
  if (ms === undefined) return '';
  const text = new Date(ms).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return chalk.dim(`(server: ${text})`);
}

const SECTIONS: { status: UploadStatus; title: string; mark: string }[] = [
  {
    status: 'notUploaded',
    title: 'Not uploaded: the server still has the version you started from',
    mark: chalk.red('x'),
  },
  { status: 'missing', title: 'Missing on the server: new file never uploaded', mark: chalk.red('x') },
  {
    status: 'different',
    title: 'Different on the server: matches neither your commit nor your last download (someone else changed it?)',
    mark: chalk.yellow('!'),
  },
  { status: 'stillOnServer', title: 'Deleted in your commits but still on the server', mark: chalk.yellow('!') },
  { status: 'notCommitted', title: 'Not committed on the work branch (not checked)', mark: chalk.yellow('!') },
  { status: 'live', title: 'Live on the server', mark: chalk.green('+') },
];

function render(
  date: string,
  server: string,
  results: FileResult[],
  strays: StrayUpload[],
  uncommitted: string[],
  skipped: string[],
): string {
  const lines: string[] = [];
  const push = (s = '') => lines.push(s);

  push(chalk.bold.underline(`Upload Check — ${date}`));
  push(chalk.dim(`${results.length} file(s) checked on ${server}`));
  if (skipped.length > 0) push(chalk.dim(`Skipped, local-only (worklog.config.json "localOnly"): ${skipped.join(', ')}`));

  for (const section of SECTIONS) {
    const matching = results.filter((r) => r.status === section.status);
    if (matching.length === 0) continue;
    push('');
    push(chalk.bold(`${section.title} (${matching.length})`));
    for (const r of matching) push(`  ${section.mark} ${r.path} ${when(r.remoteTime)}`);
  }

  if (strays.length > 0) {
    push('');
    push(chalk.bold(`Also changed on the server that day, not in your commits (${strays.length})`));
    for (const s of strays) {
      const note =
        s.sameAsLocal === true
          ? 'same as your local copy: probably uploaded by mistake, no code change'
          : s.sameAsLocal === false
            ? 'differs from your local copy: someone else, or a wrong file? download it and worklog sync'
            : 'not in your repo';
      push(`  ${chalk.yellow('!')} ${s.path} ${when(s.remoteTime)}`);
      push(chalk.dim(`      ${note}`));
    }
  }

  if (uncommitted.length > 0) {
    push('');
    push(chalk.bold(`Uncommitted local changes, not checked: commit them first (${uncommitted.length})`));
    for (const p of uncommitted) push(`  ${chalk.yellow('!')} ${p}`);
  }

  const live = results.filter((r) => r.status === 'live');
  push('');
  push(chalk.bold('Summary'));
  push(`  Live:             ${chalk.green(String(live.length))} of ${results.length}`);
  push(`  Need attention:   ${results.length - live.length}`);
  push(`  Unexpected files: ${strays.length}`);

  if (live.length > 0) {
    push('');
    push(chalk.bold('Uploaded files (verified on the server)'));
    for (const r of live) push(`  ${r.path}`);
  }

  return lines.join('\n');
}
